// Engine terminal status hooks and event files.
// Hooks append JSON events one per line to each conversation's file. The runner watches the directory and reads new lines to update terminal state.
import { type FSWatcher, watch } from 'node:fs';
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { EngineTerminal } from '../shared/contracts';
import { systemPowerShellPath } from './windows-system';

/** Pass the event file path to the CLI through this variable. Hooks write only when it is set. */
export const EVENTS_ENV = 'LAIR_TERMINAL_EVENTS';
const READ_LIMIT = 4 * 1024 * 1024;
const LINE_LIMIT = 1024 * 1024;

export function eventsFolder(dataDir: string): string { return join(dataDir, 'terminal-events'); }
/** Use a new event file name (token) each run. Never truncate and reuse a path. */
export function eventsFile(dataDir: string, sessionId: string, token: string): string { return join(eventsFolder(dataDir), `${sessionId}.${token}.jsonl`); }
const EVENTS_NAME = /^([\da-f-]{36})\.([\da-f-]{36})\.jsonl$/i;

/**
 * macOS/Linux sh hook. Write incoming JSON unchanged for full, otherwise only the event name to keep large inputs like tool results off disk.
 * Keep stdout empty because Claude adds startup and prompt hook output to context. Always exit successfully.
 */
function hookCommand(event: string, full: boolean): string {
  const write = full ? `{ cat; printf '\\n'; } >> "$${EVENTS_ENV}"` : `cat >/dev/null; printf '%s\\n' '{"hook_event_name":"${event}"}' >> "$${EVENTS_ENV}"`;
  return `if [ -n "$${EVENTS_ENV}" ]; then ${write}; else cat >/dev/null; fi; exit 0`;
}

const hook = (event: string, full: boolean, matcher?: string) =>
  [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: hookCommand(event, full), timeout: 10 }] }];

function encodePsCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Grok status hook. On Windows, read UTF-8 stdin and append to the event file specified solely by the environment variable. */
function grokHookCommand(event: string, full: boolean): string {
  if (process.platform !== 'win32') return hookCommand(event, full);
  const body = full
    ? "$ErrorActionPreference='Stop';try{$u=[System.Text.UTF8Encoding]::new($false);$r=[System.IO.StreamReader]::new([Console]::OpenStandardInput(),$u);$s=$r.ReadToEnd();$p=[Environment]::GetEnvironmentVariable('LAIR_TERMINAL_EVENTS');if(-not [string]::IsNullOrEmpty($p)){[System.IO.File]::AppendAllText($p,$s+[char]10,$u)}}catch{};exit 0"
    : `$ErrorActionPreference='Stop';try{$u=[System.Text.UTF8Encoding]::new($false);$r=[System.IO.StreamReader]::new([Console]::OpenStandardInput(),$u);$null=$r.ReadToEnd();$p=[Environment]::GetEnvironmentVariable('LAIR_TERMINAL_EVENTS');if(-not [string]::IsNullOrEmpty($p)){[System.IO.File]::AppendAllText($p,'${JSON.stringify({ hook_event_name: event }).replace(/'/g, "''")}'+[char]10,$u)}}catch{};exit 0`;
  // Double-quote the path so cmd and command-line parsing treat spaces as part of one argument. Paths cannot contain double quotes.
  return `"${systemPowerShellPath()}" -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encodePsCommand(body)}`;
}

const grokHook = (event: string, full: boolean) =>
  [{ hooks: [{ type: 'command', command: grokHookCommand(event, full), timeout: 10 }] }];

/** Claude --settings hooks apply only to this session. Skip Windows until hook commands are verified. */
export function claudeHookSettings(): string | undefined {
  if (process.platform === 'win32') return undefined;
  return JSON.stringify({ hooks: {
    SessionStart: hook('SessionStart', true), UserPromptSubmit: hook('UserPromptSubmit', true), Stop: hook('Stop', true),
    StopFailure: hook('StopFailure', true), Notification: hook('Notification', true), PermissionRequest: hook('PermissionRequest', true),
    PostToolUse: hook('PostToolUse', false, '*'), SessionEnd: hook('SessionEnd', true),
  } });
}

/** Grok reads hooks only from a file in its directory. This app-managed hook does nothing in chat mode without the event file variable. */
export function grokHookFile(): string | undefined {
  return `${JSON.stringify({ hooks: {
    SessionStart: grokHook('SessionStart', true), UserPromptSubmit: grokHook('UserPromptSubmit', true),
    Stop: grokHook('Stop', true), SessionEnd: grokHook('SessionEnd', true),
  } }, null, 2)}\n`;
}

/**
 * Avoid Codex hooks passed via -c because they prompt for trust and persist it in the user's config.toml.
 * Enable session-only terminal notifications (OSC 9) for turn completion and approval requests in the UI. Preserve the user's notify setting.
 */
export function codexNotifyArgs(): string[] {
  return ['-c', 'tui.notification_method="osc9"', '-c', 'tui.notifications=["agent-turn-complete","approval-requested"]',
    '-c', 'tui.notification_condition="always"'];
}

/**
 * Codex terminal conversation IDs cannot be assigned in advance. Search today's and yesterday's logs created since the cutoff
 * for the newest matching directory, excluding Lair chat (source lair) and exec. Concurrent Codex terminals in one directory can cause mismatches.
 */
export async function findCodexSession(codexHome: string, cwd: string, since: string): Promise<string | undefined> {
  const from = Date.parse(since) - 5_000;
  const folders = new Set<string>();
  for (const at of [new Date(), new Date(Date.now() - 86_400_000)]) {
    folders.add(join(codexHome, 'sessions', String(at.getFullYear()), String(at.getMonth() + 1).padStart(2, '0'), String(at.getDate()).padStart(2, '0')));
  }
  let best: { id: string; at: number } | undefined;
  for (const folder of folders) {
    for (const name of await readdir(folder).catch(() => [] as string[])) {
      if (!/^rollout-.*\.jsonl$/.test(name)) continue;
      const path = join(folder, name);
      const info = await stat(path).catch(() => undefined);
      if (!info || info.mtimeMs < from) continue;
      const handle = await open(path, 'r').catch(() => undefined);
      if (!handle) continue;
      try {
        // Long base instructions can push the first session_meta line past 64 KB (113 KB observed). Extract only required fields from the first 16 KB.
        const buffer = Buffer.alloc(16 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        const head = buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0];
        const field = (key: string) => {
          const match = new RegExp(`"${key}":("(?:[^"\\\\]|\\\\.)*")`).exec(head);
          try { return match ? JSON.parse(match[1]) as string : undefined; } catch { return undefined; }
        };
        const id = field('id');
        const at = Date.parse(field('timestamp') ?? '');
        if (!/"type":"session_meta"/.test(head) || field('cwd') !== cwd || !id || !/^[\w-]{1,200}$/.test(id) || !(at >= from)
          || /^lair/.test(field('originator') ?? '') || field('source') === 'exec') continue;
        if (!best || at > best.at) best = { id, at };
      } catch { /* Skip files still being written or in another format. */ } finally { await handle.close(); }
    }
  }
  return best?.id;
}

/**
 * Check whether the CLI persisted this conversation. Without hooks (Windows), no first-prompt event arrives, so use this to choose
 * between --resume and a fresh --session-id with the same ID. Claude uses projects/<folder>/<id>.jsonl under its config directory and Grok uses
 * sessions/<folder>/<id> under the app's Grok directory. Search all folders because naming varies by engine and OS.
 */
export async function cliSessionSaved(kind: 'claude' | 'grok', root: string, id: string): Promise<boolean> {
  if (!/^[\w-]{1,200}$/.test(id)) return false;
  const base = join(root, kind === 'claude' ? 'projects' : 'sessions');
  for (const name of await readdir(base).catch(() => [] as string[])) {
    const info = await stat(join(base, name, kind === 'claude' ? `${id}.jsonl` : id)).catch(() => undefined);
    if (info && (kind === 'claude' ? info.isFile() : info.isDirectory())) return true;
  }
  return false;
}

/** Extract event name, CLI conversation ID and prompt text. Normalize engine-specific names such as SessionStart and session_start. */
export interface HookEvent { name: string; session?: string; prompt?: string; notification?: string }
export function parseHookEvent(line: string): HookEvent | undefined {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const text = (item: unknown) => typeof item === 'string' && item ? item : undefined;
  const name = String(v.hook_event_name ?? v.hookEventName ?? v.type ?? '').replace(/[-_\s]/g, '').toLowerCase();
  if (!name) return undefined;
  const session = text(v.session_id) ?? text(v.sessionId) ?? text(v['thread-id']);
  const inputs = v['input-messages'];
  const prompt = text(v.prompt) ?? (Array.isArray(inputs) ? text(inputs.at(-1)) : undefined);
  return { name, ...(session && /^[\w-]{1,200}$/.test(session) ? { session } : {}), ...(prompt ? { prompt } : {}),
    ...(text(v.notification_type) ? { notification: text(v.notification_type) } : {}) };
}

/**
 * Update terminal state and return true on change. If a start event has a different ID (e.g. Claude /clear), store it and reset
 * to the state before the first prompt. firstPrompt identifies this CLI conversation's first prompt for title selection.
 */
export function applyHookEvent(terminal: EngineTerminal, event: HookEvent, now: string): { changed: boolean; firstPrompt?: string } {
  const before = JSON.stringify(terminal);
  let firstPrompt: string | undefined;
  const set = (state: EngineTerminal['state']) => { if (terminal.state !== state) { terminal.state = state; terminal.stateAt = now; } };
  switch (event.name) {
    case 'sessionstart':
      if (event.session && event.session !== terminal.cliSession) { terminal.cliSession = event.session; terminal.started = false; }
      set('waiting');
      break;
    case 'userpromptsubmit':
      if (!terminal.started) firstPrompt = event.prompt;
      terminal.started = true;
      if (event.prompt) terminal.lastPrompt = event.prompt.split('\n').map(line => line.trim()).find(Boolean)?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
      set('working');
      break;
    case 'posttooluse':
      if (terminal.state === 'asking') set('working');
      break;
    case 'permissionrequest':
      set('asking');
      break;
    case 'notification':
      if (event.notification === 'permission_prompt') set('asking');
      break;
    case 'stop': case 'stopfailure': case 'agentturncomplete':
      set('waiting');
      terminal.doneAt = now;
      break;
    case 'sessionend':
      set('ended');
      break;
    default:
      return { changed: false };
  }
  return { changed: JSON.stringify(terminal) !== before, ...(firstPrompt ? { firstPrompt } : {}) };
}

/**
 * Watch the event directory and forward new lines by conversation. Keep offsets only in memory.
 * Create a fresh file name per terminal launch and accept only paths registered for the current run. Stop or SessionEnd events
 * from surviving older CLIs or hooks cannot affect new terminal state, history or notifications. Clean up old files on a new launch,
 * confirmed exit or next host startup. Cleanup failures are harmless because the paths are unregistered.
 * Coalesce notifications arriving during a read of the same file into one follow-up read.
 */
export class TerminalEvents {
  private watcher: FSWatcher | undefined;
  /** Current event file per conversation. Discard events from unregistered paths. */
  private readonly registered = new Map<string, { path: string; run: number }>();
  /**
   * Unregistered previous runs awaiting confirmed exit, keyed by path with conversation and run IDs.
   * Delete only on confirmed exit (finished) or next host startup. Ignore events even if the file remains.
   */
  private readonly unconfirmed = new Map<string, { sessionId: string; run: number }>();
  private readonly offsets = new Map<string, number>();
  private readonly reading = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();

  constructor(private readonly dataDir: string, private readonly onLines: (sessionId: string, lines: string[]) => void,
    private readonly report: (message: string) => void) {}

  /** Create and watch the directory. Remove stale event files since no CLI will resume writing them after downtime. */
  async start(): Promise<void> {
    const folder = eventsFolder(this.dataDir);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    for (const name of await readdir(folder).catch(() => [] as string[])) {
      if (name.endsWith('.jsonl')) await rm(join(folder, name), { force: true }).catch(() => undefined);
    }
    try {
      this.watcher = watch(folder, { persistent: false }, (_event, name) => {
        const match = typeof name === 'string' ? EVENTS_NAME.exec(name) : null;
        if (!match) return;
        const path = join(folder, name as string);
        if (this.registered.get(match[1])?.path === path) this.read(match[1], path);
      });
      this.watcher.on('error', error => this.report(`엔진 터미널 이벤트 폴더를 감시하지 못했습니다. ${error.message}`));
    } catch (error) { this.report(`엔진 터미널 이벤트 폴더를 감시하지 못했습니다. ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Unregister the conversation and discard read state. The caller decides when to delete the file. */
  private unregister(sessionId: string): { path: string; run: number } | undefined {
    const previous = this.registered.get(sessionId);
    if (!previous) return undefined;
    this.registered.delete(sessionId);
    this.offsets.delete(previous.path);
    this.again.delete(previous.path);
    return previous;
  }

  /**
   * Before launching the CLI, register a fresh event path at offset zero. Unregister the previous run
   * but keep its file until its exit is confirmed.
   */
  async reset(sessionId: string, run: number): Promise<string> {
    const previous = this.unregister(sessionId);
    if (previous) this.unconfirmed.set(previous.path, { sessionId, run: previous.run });
    const path = eventsFile(this.dataDir, sessionId, randomUUID());
    this.registered.set(sessionId, { path, run });
    this.offsets.set(path, 0);
    return path;
  }

  /**
   * On confirmed exit of the current run, serialize reads to drain and forward remaining events, then unregister and delete the file.
   * Ignore files recreated by late hooks after unregistration. If a new run is registered, delete only the old file.
   */
  async finished(sessionId: string, run: number): Promise<void> {
    const current = this.registered.get(sessionId);
    if (current && current.run === run) {
      const path = current.path;
      while (this.reading.has(path)) await this.reading.get(path);
      const final = (async () => {
        for (;;) {
          const before = this.offsets.get(path) ?? 0;
          await this.readNew(sessionId, path);
          if ((this.offsets.get(path) ?? 0) === before) return;
        }
      })().catch(() => undefined);
      this.reading.set(path, final);
      await final;
      this.reading.delete(path);
      if (this.registered.get(sessionId) === current) this.unregister(sessionId);
      // reset() may have marked this path unconfirmed during the read. Remove it now that exit is confirmed.
      this.unconfirmed.delete(path);
      await rm(path, { force: true }).catch(() => undefined);
      return;
    }
    for (const [path, item] of this.unconfirmed) {
      if (item.sessionId !== sessionId || item.run !== run) continue;
      this.unconfirmed.delete(path);
      await rm(path, { force: true }).catch(() => undefined);
    }
  }

  /** Delete event files with the conversation. */
  async remove(sessionId: string): Promise<void> {
    const previous = this.unregister(sessionId);
    if (previous) void rm(previous.path, { force: true }).catch(() => undefined);
  }

  close(): void { this.watcher?.close(); this.watcher = undefined; }

  private read(sessionId: string, path: string) {
    if (this.reading.has(path)) { this.again.add(path); return; }
    const job = this.readNew(sessionId, path).catch(error => this.report(`엔진 터미널 이벤트를 읽지 못했습니다. ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        this.reading.delete(path);
        if (this.again.delete(path)) this.read(sessionId, path);
      });
    this.reading.set(path, job);
  }

  private async readNew(sessionId: string, path: string) {
    if (this.registered.get(sessionId)?.path !== path) return;
    const info = await stat(path).catch(() => undefined);
    if (!info) return;
    let offset = this.offsets.get(path) ?? 0;
    // Restart from the beginning if the file shrank.
    if (info.size < offset) offset = 0;
    if (info.size === offset) return;
    const length = Math.min(info.size - offset, READ_LIMIT);
    const handle = await open(path, 'r');
    let text: string;
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      text = buffer.subarray(0, bytesRead).toString('utf8');
    } finally { await handle.close(); }
    // Discard events if this run was unregistered during the read because a new run started.
    if (this.registered.get(sessionId)?.path !== path) return;
    // Use only complete lines through the last newline. Defer partial lines to the next notification and skip oversized lines.
    const end = text.lastIndexOf('\n');
    if (end < 0) {
      if (length >= LINE_LIMIT) this.offsets.set(path, offset + length);
      return;
    }
    const used = Buffer.byteLength(text.slice(0, end + 1), 'utf8');
    this.offsets.set(path, offset + used);
    const lines = text.slice(0, end).split('\n').filter(line => line.trim() && line.length <= LINE_LIMIT);
    if (lines.length) this.onLines(sessionId, lines);
    if (length === READ_LIMIT) this.read(sessionId, path);
  }
}
