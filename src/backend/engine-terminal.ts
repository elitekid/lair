// Engine terminal status hooks and event files.
// Hooks append JSON events one per line to each conversation's file. The runner watches the directory and reads new lines to update terminal state.
import { type FSWatcher, watch } from 'node:fs';
import { TerminalFiles } from './claude-terminal-native';
export { cliSessionSaved, findCodexSession } from './claude-terminal-native';
import type { EngineTerminal } from '../shared/contracts';
import { systemPowerShellPath } from './windows-system';

/** Pass the event file path to the CLI through this variable. Hooks write only when it is set. */
export const EVENTS_ENV = 'LAIR_TERMINAL_EVENTS';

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

/** Forward directory notifications. Pruv owns file lifetimes and drains confirmed exits. */
export class TerminalEvents extends TerminalFiles {
  private watcher: FSWatcher | undefined;

  async start(): Promise<void> {
    const folder = await this.prepare();
    try {
      this.watcher = watch(folder, { persistent: false }, (_event, name) => {
        if (typeof name === 'string') this.notify(name);
      });
      this.watcher.on('error', error => this.report(`엔진 터미널 이벤트 폴더를 감시하지 못했습니다. ${error.message}`));
    } catch (error) { this.report(`엔진 터미널 이벤트 폴더를 감시하지 못했습니다. ${error instanceof Error ? error.message : String(error)}`); }
  }

  close(): void { this.watcher?.close(); this.watcher = undefined; }
}
