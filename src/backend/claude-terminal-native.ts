import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { checkpoints, writeIoError } from './checkpoint-native';

interface Channels { readonly channels: unique symbol }
interface Registry { readonly registry: unique symbol }
interface Step {
  path: string; offset: number; erase: string[]; wait: string; signal: string; deliver: string; report: boolean;
}
interface Native {
  chNew(): Channels;
  chSettings(state: Channels, project: string, account: string, env: string, home: string, minimal: boolean): string;
  chSessionEnd(account: string, project: string, home: string, platform: string): Promise<boolean>;
  teSaved(kind: string, root: string, id: string): Promise<boolean>;
  teCodex(home: string, cwd: string, since: number): Promise<string>;
  teNew(data: string): Registry;
  teStart(state: Registry, signal: AbortSignal): Promise<{ folder: string; code: number }>;
  teReset(state: Registry, session: string, run: number): string;
  teNotify(state: Registry, name: string): Step;
  teFinish(state: Registry, session: string, run: number, remove: boolean): Step;
  teIo(step: Step): Promise<{ next: number; more: boolean; lines: string[]; code: number; op: string }>;
  teComplete(state: Registry, path: string, next: number, more: boolean): Step;
}

function native(): Native { return checkpoints() as unknown as Native; }

let channels: Channels | undefined;
type Settings = { enabledPlugins: Record<string, false>; disabledMcpjsonServers?: string[] };
function settings(project: string, account: string, minimal: boolean): Settings {
  const api = native();
  return JSON.parse(api.chSettings(channels ??= api.chNew(), project, account, process.env.CLAUDE_CONFIG_DIR ?? '', homedir(), minimal)) as Settings;
}
export function channelSettings(project = '', account = ''): Settings { return settings(project, account, false); }
export function minimalChannelSettingsOf(account = ''): Settings { return settings('', account, true); }
export function claudeHasSessionEndHook(account: string | undefined, project: string): Promise<boolean> {
  return native().chSessionEnd(account ?? '', project, homedir(), process.platform);
}

export function cliSessionSaved(kind: 'claude' | 'grok', root: string, id: string): Promise<boolean> {
  return native().teSaved(kind, root, id);
}
export async function findCodexSession(home: string, cwd: string, since: string): Promise<string | undefined> {
  return await native().teCodex(home, cwd, Date.parse(since)) || undefined;
}

export class TerminalFiles {
  private readonly state: Registry;
  // Only JS promise continuations live here. Pruv supplies both ends of each completion signal.
  private readonly completions = new EventEmitter();

  constructor(dataDir: string, private readonly onLines: (session: string, lines: string[]) => void,
    protected readonly report: (message: string) => void) {
    this.state = native().teNew(dataDir);
  }

  protected async prepare(): Promise<string> {
    const { folder, code } = await native().teStart(this.state, new AbortController().signal);
    if (code) throw writeIoError(code, 'mkdir', folder);
    return folder;
  }

  async reset(session: string, run: number): Promise<string> {
    const path = native().teReset(this.state, session, run);
    if (!path) throw new Error(/* i18n-keep: Internal failure when the OS random source is unavailable. */ '엔진 터미널 이벤트 파일 이름을 만들지 못했습니다.');
    return path;
  }

  protected notify(name: string): void { void this.forward(native().teNotify(this.state, name)); }
  finished(session: string, run: number): Promise<void> { return this.forward(native().teFinish(this.state, session, run, false)); }
  async remove(session: string): Promise<void> { void this.forward(native().teFinish(this.state, session, 0, true)); }

  // Relay worker results back to the owner on the JS thread. The opaque state
  // stays available to watch and reset while the worker owns its request.
  private async forward(step: Step): Promise<void> {
    const api = native();
    if (step.wait) return new Promise<void>(resolve => this.completions.once(step.wait, resolve));
    while (step.path || step.erase.length) {
      const { path, signal } = step;
      const batch = await api.teIo(step);
      if (signal) this.completions.emit(signal);
      if (!path) return;
      step = api.teComplete(this.state, path, batch.next, batch.more);
      try {
        if (batch.code) throw writeIoError(batch.code, batch.op, path);
        if (step.deliver && batch.lines.length) this.onLines(step.deliver, batch.lines);
      } catch (error) {
        if (step.report) this.report(`엔진 터미널 이벤트를 읽지 못했습니다. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
