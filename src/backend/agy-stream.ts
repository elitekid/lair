// Parse agy stream-json events and launch the process.
// Events include init (conversation_id, model, cwd), step_update (agent_response text_delta or tool_name, tool_info.parameters and state for tool steps), and result (status, response, usage, denied_actions).
// The format is undocumented. Accept fields at the top level or inside step or data.
import type { Activity } from '../shared/contracts';
import { ACTIVITY_LIMIT, WORKER_PARTIAL_REPLY_MAX, type EngineInput, type WorkerInput } from './engine-contract';
import { appToolActivityTitle } from './app-action-descriptions';
import type { UiLanguage } from '../shared/i18n/core';
import { wire, wireKo, wireLocal, WireError, type WireKey, type WireText } from '../shared/i18n/wire';
import { spawnEngine } from './engine-children';
import { trackWorkerRun } from './worker-run';
import { captureStartId, terminateProcessTree, type StartId, type TerminateResult } from './process-tree';
import { attachWindowsJob } from './win-job';
import { AGY_START_WAIT_MS, addAgyMcp, withAgyStart, writeAgyRules, type AgyMcpEntry, type AgyRules } from './agy-home';
import { replyEvent } from './engine-rpc-native';
import { engineEvents, withRecords, type AgyOutcomeRecord } from './engine-events-native';

type AgyDenied = AgyOutcomeRecord['denied'][number];

/** Match the claude-cli.ts and Grok line limit. Fail if a line exceeds it before a newline. */
const MAX_LINE = 16 * 1024 * 1024;
/** Retain only this stderr tail. Also discard truncated leading fragments in failure diagnostics. */
export const AGY_STDERR_KEEP = 8 * 1024;
/** Extra wait before closing streams if close never arrives after descendant cleanup. */
const CLOSE_AFTER_REAP_MS = 2_000;

/** agy's own tools that map to the activity kinds other engines use. The row then shows the tool kind and its input. */
const AGY_TOOL_SHAPE: Record<string, Pick<Activity, 'kind' | 'action'>> = {
  run_command: { kind: 'command' }, view_file: { kind: 'command', action: 'read' }, read_file: { kind: 'command', action: 'read' },
  grep_search: { kind: 'command', action: 'search' }, find_by_name: { kind: 'command', action: 'search' }, list_dir: { kind: 'command', action: 'list' },
  write_to_file: { kind: 'file-change' }, write_file: { kind: 'file-change' }, edit_file: { kind: 'file-change' }, sed_file: { kind: 'file-change' },
  replace_file_content: { kind: 'file-change' }, multi_replace_file_content: { kind: 'file-change' }, notebook_edit: { kind: 'file-change' },
  search_web: { kind: 'web-search' }, read_url_content: { kind: 'web-search' },
  invoke_subagent: { kind: 'agent' }, define_subagent: { kind: 'agent' }, manage_subagents: { kind: 'agent' }, browser_subagent: { kind: 'agent' },
};

/** The other tools agy declares in its init event. Each gets a label instead of its raw name. */
const AGY_TOOL_LABEL: Record<string, WireKey> = {
  ask_question: 'wireWork.activity.agyTool.askQuestion', ask_permission: 'wireWork.activity.agyTool.permission',
  ask_custom_permission: 'wireWork.activity.agyTool.permission', list_permissions: 'wireWork.activity.agyTool.permissionList',
  manage_task: 'wireWork.activity.agyTool.task', command_status: 'wireWork.activity.agyTool.commandStatus',
  send_command_input: 'wireWork.activity.agyTool.commandInput', wait: 'wireWork.activity.agyTool.wait', wait_5_seconds: 'wireWork.activity.agyTool.wait',
  schedule: 'wireWork.activity.agyTool.schedule', send_message: 'wireWork.activity.agyTool.message', manage_inbox: 'wireWork.activity.agyTool.inbox',
  list_resources: 'wireWork.activity.agyTool.resource', read_resource: 'wireWork.activity.agyTool.resource',
  list_plugin_accounts: 'wireWork.activity.agyTool.plugin', search_marketplace: 'wireWork.activity.agyTool.plugin',
  generate_image: 'wireWork.activity.agyTool.image', run_workflow: 'wireWork.activity.agyTool.workflow',
  notebook_execution: 'wireWork.activity.agyTool.notebook', delete_knowledge: 'wireWork.activity.agyTool.knowledge', finish: 'wireWork.activity.agyTool.finish',
};
const AGY_BROWSER_TOOL = /^(?:browser_|capture_browser_|click_browser_|execute_browser_|list_browser_|open_browser_|read_browser_)/;

type AgyActivity = Pick<Activity, 'kind' | 'action' | 'title' | 'titleCut' | 'titleI18n' | 'detail'>;
const labelled = (titleI18n: WireText): Pick<Activity, 'title' | 'titleI18n'> => ({ title: wireKo(titleI18n), titleI18n });

/** agy's step checklist, shown as the plan row of other engines. */
function agyPlan(steps: unknown): AgyActivity {
  // Leave out skipped steps so a finished request does not list them as remaining.
  const list = ((Array.isArray(steps) ? steps : []) as Array<{ status?: unknown; title?: unknown } | null>).filter(step => step?.status !== 'skipped');
  if (!list.length) return { kind: 'plan', ...labelled(wire('wireWork.activity.acp.plan')) };
  const done = list.filter(step => step?.status === 'done').length;
  const mark = (status: unknown) => status === 'done' ? '[x]' : status === 'in_progress' ? '[>]' : '[ ]';
  return { kind: 'plan', ...labelled(wire('wireWork.activity.stepsDone', { done, total: list.length })),
    detail: list.map(step => `${mark(step?.status)} ${String(step?.title ?? '')}`).join('\n') };
}

/** Describe one of agy's own tools for the chat. Unknown names keep agy's name and input. */
function agyToolActivity(name: string, target = ''): AgyActivity {
  const shape = AGY_TOOL_SHAPE[name];
  // The parser ends a cut target with an ellipsis.
  if (shape?.kind === 'command') return { ...shape, title: target, titleCut: target.endsWith('…') };
  if (shape?.kind === 'agent' && !target) return { ...shape, ...labelled(wire('wireWork.activity.agyTool.subagent')) };
  if (shape) return { ...shape, title: target };
  const label = AGY_BROWSER_TOOL.test(name) ? 'wireWork.activity.agyTool.browser' : AGY_TOOL_LABEL[name];
  return label ? { kind: 'tool', ...labelled(wire(label)) } : { kind: 'tool', title: target ? `${name} ${target}` : name };
}

/** Format denied actions for display, keeping agy's names for unknown actions. */
function deniedName(item: AgyDenied, language: UiLanguage): string {
  const key = `${item.action} ${item.displayName}`.toLowerCase();
  if (/write|edit|create|replace/.test(key)) return wireLocal(wire('wireExtra.agy.denied.write'), '파일 쓰기', language);
  if (/command|shell|bash|terminal/.test(key)) return wireLocal(wire('wireExtra.agy.denied.command'), '명령 실행', language);
  if (/read_url|fetch|browse/.test(key)) return wireLocal(wire('wireExtra.agy.denied.url'), '주소 읽기', language);
  if (/read|view|list|grep|search/.test(key)) return wireLocal(wire('wireExtra.agy.denied.read'), '파일 읽기', language);
  if (/mcp/.test(key)) return wireLocal(wire('wireExtra.agy.denied.mcp'), 'MCP 도구', language);
  return (item.displayName || item.action).slice(0, 60).replace(/[\uD800-\uDBFF]$/, '');
}

/** Append denials in the run's instructionLanguage since they become part of the reply. Return empty text if absent. Never assume denied_actions succeeded. */
function deniedNote(denied: AgyDenied[], language: UiLanguage): string {
  const names = [...new Set(denied.map(item => deniedName(item, language)).filter(Boolean))];
  return names.length ? wireLocal(wire('wireExtra.agy.deniedNote', { names: names.join(', ') }), `agy 가 허용받지 못한 동작: ${names.join(', ')}`, language) : '';
}

export interface AgyLaunch {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  home: string;
  rules: AgyRules;
  prepareHooks?(): Promise<{ env: NodeJS.ProcessEnv; rules: AgyRules } | undefined>;
  /** This run's MCP entries, the only app entries left in mcp_config.json at launch. The caller that opened the gateway calls removeAgyMcp after the run. */
  mcp?: AgyMcpEntry[];
  signal?: AbortSignal;
  /** Report PID and start time (ms) immediately after spawn, before init. */
  onSpawn?(pid: number, startedAt: number): void;
  reader: ReturnType<typeof agyReader>;
}

export interface AgyOutcome {
  exitCode: number | null;
  /** Termination signal, if any. The exit code is then null. */
  signal?: NodeJS.Signals | null;
  stderr: string;
  /** Launch or output failure, such as a missing executable or oversized line. */
  failure?: Error;
  /** terminateProcessTree.reaped is true for verified Windows cleanup, false for failed verification or surviving descendants, null if unchecked (macOS/Linux send signals only), and absent if launch failed before cleanup. */
  treeReaped?: boolean | null;
}

export interface AgyRun {
  pid?: number;
  startedAt: number;
  startId: Promise<StartId>;
  /** Check start time and terminate this process tree. Callers may ignore the returned reaped result. */
  stop(): Promise<TerminateResult>;
  done: Promise<AgyOutcome>;
}

/**
 * Serialize rule writes and launches per HOME. Start agy and wait for init, exit or failure.
 * Kill the process and throw if init takes over 60 seconds. run.done settles on process exit.
 * The next launch waits longer, until agy records the request: agy reads mcp_config.json again right after init.
 */
export function launchAgy(launch: AgyLaunch): Promise<AgyRun> {
  const aborted = () => Object.assign(new Error('agy 시작 전에 중지했습니다.'), { name: 'AbortError', i18n: wire('wireEngine.agy.startAborted') });
  return withAgyStart(launch.home, launch.signal, async section => {
    if (launch.signal?.aborted) throw aborted();
    const hooks = await launch.prepareHooks?.();
    const env = { ...launch.env };
    for (const key of Object.keys(env)) {
      if (/^(LAIR_AGY_(HOOK|STEER)_|ELECTRON_RUN_AS_NODE$)/i.test(key)) delete env[key];
    }
    if (hooks) Object.assign(env, hooks.env);
    await writeAgyRules(launch.home, hooks?.rules ?? launch.rules);
    // Runs without MCP servers also clear other runs' entries. A broken config does not stop them.
    await addAgyMcp(launch.home, launch.mcp ?? []).catch(error => { if (launch.mcp?.length) throw error; });
    // Skip launch if cancelled while writing rules. The next launch overwrites them.
    if (launch.signal?.aborted) throw aborted();
    return new Promise<AgyRun>((resolveRun, rejectRun) => {
      let child;
      try {
        child = spawnEngine('agy', launch.binary, launch.args, {
          cwd: launch.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
        });
      } catch (error) { rejectRun(error instanceof Error ? error : new Error(String(error))); return; }
      const startedAt = Date.now();
      if (child.pid) { try { launch.onSpawn?.(child.pid, startedAt); } catch { /* Ignore notification failures. */ } }
      // Immediately attach the process and descendants to a Windows job object. Log failures and fall back to taskkill. No effect on macOS/Linux.
      attachWindowsJob(child);
      const startId = captureStartId(child.pid);
      // Track descendants on macOS/Linux even when shell tools start separate process groups. terminateProcessTree stops tracking after cleanup.
      const trackKey = trackWorkerRun('agy', child.pid);
      // Save the first stop cleanup result for outcome.treeReaped. On normal exit, clean up once at close.
      let reaping: Promise<TerminateResult> | undefined;
      const stop = () => { const stopping = terminateProcessTree(child.pid, { graceMs: 1_500, startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null }); reaping ??= stopping; return stopping; };
      let stderr = '';
      let failure: Error | undefined;
      let started = false;
      // The caller resumes on init. The HOME slot is released by the next event, or by termination. On timeout, wait for confirmed exit.
      const markStarted = () => { if (started) return; started = true; resolveRun(run); };
      const release = () => { clearTimeout(startTimer); section.finish(); markStarted(); };
      const parser = launch.reader.attach(markStarted, release);
      const done = new Promise<AgyOutcome>(settle => {
        child.once('error', error => { failure = new WireError(wire('wireEngine.agy.launchFailed', { reason: error.message }), `agy 를 실행하지 못했습니다. ${error.message}`); release(); settle({ exitCode: null, stderr, failure }); });
        let finished = false;
        const finish = (code: number | null) => {
          if (finished) return;
          finished = true;
          parser.end();
          if (parser.overflow && !failure) failure = new WireError(wire('wireEngine.agy.lineTooLong'), 'agy 가 너무 긴 한 줄을 보냈습니다.');
          release();
          // Reap leftover descendants such as test servers even on normal worker exit via process groups or Windows jobs. terminateProcessTree checks start time.
          if (child.pid) reaping ??= terminateProcessTree(child.pid, { graceMs: 1_500, startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null });
          void (reaping ?? Promise.resolve(undefined)).then(cleanup => {
            settle({ exitCode: code, signal: child.signalCode, stderr, ...(failure ? { failure } : {}), ...(cleanup ? { treeReaped: cleanup.reaped } : {}) });
          });
        };
        // Start cleanup at exit because descendants holding stdout or stderr can block close. Return after close or a short timeout.
        let closed = false;
        let onClosed = () => {};
        child.once('exit', code => {
          if (finished) return;
          if (child.pid) reaping ??= terminateProcessTree(child.pid, { graceMs: 1_500, startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null });
          void (reaping ?? Promise.resolve(undefined)).then(async () => {
            if (!closed) {
              const timer = new Promise<void>(resolve => { const handle = setTimeout(resolve, CLOSE_AFTER_REAP_MS); handle.unref(); });
              await Promise.race([new Promise<void>(resolve => { onClosed = resolve; }), timer]);
            }
            if (finished) return;
            // If close still hasn't arrived after cleanup, close streams and return. Pending output may be lost.
            if (!closed) { try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* Already closed. */ } }
            finish(code);
          });
        });
        child.once('close', code => { closed = true; onClosed(); finish(code); });
      });
      const run: AgyRun = { pid: child.pid, startedAt, startId, stop, done };
      const startTimer = setTimeout(() => {
        // Init arrived but nothing after it: let the next launch go and keep this run.
        if (started) { section.finish(); return; }
        started = true;
        stop();
        section.finish(done);
        rejectRun(new WireError(wire('wireEngine.agy.startTimeout', { seconds: Math.round(AGY_START_WAIT_MS / 1000) }), `agy 가 ${Math.round(AGY_START_WAIT_MS / 1000)}초 안에 시작하지 않아 멈췄습니다.`));
      }, AGY_START_WAIT_MS);
      child.stdout.on('data', (chunk: Buffer) => {
        try { parser.push(chunk); } catch (error) { failure = error instanceof Error ? error : new Error(String(error)); stop(); }
        if (parser.overflow) { failure ??= new WireError(wire('wireEngine.agy.lineTooLong'), 'agy 가 너무 긴 한 줄을 보냈습니다.'); stop(); }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-AGY_STDERR_KEEP); });
      const onAbort = () => stop();
      if (launch.signal?.aborted) onAbort();
      else {
        launch.signal?.addEventListener('abort', onAbort, { once: true });
        void done.then(() => launch.signal?.removeEventListener('abort', onAbort));
      }
    });
  });
}

const activityStatus = ['running', 'completed', 'failed', 'declined'] as const;
const workerKinds = ['other', 'read', 'list', 'search'] as const;

type AgyOptions = { language: UiLanguage } & (
  { worker: true; files: boolean; activity: WorkerInput['onActivity']; answer: WorkerInput['onAnswer'] } |
  { worker: false; thread?: string; auxiliary?: 'compact' | 'summary'; event: EngineInput['onEvent']; ready(): void }
);

export function agyReader(options: AgyOptions) {
  const api = engineEvents(), state = api.start(MAX_LINE, 0, 5);
  api.agyBegin(state, options.worker, options.worker && options.files, options.worker ? '' : options.thread ?? '', ACTIVITY_LIMIT, WORKER_PARTIAL_REPLY_MAX);

  function outcome(partial = false, advance = false) {
    const r = api.agyOutcome(state, partial, advance, !options.worker && options.auxiliary === 'compact');
    const usage = r.input < 0 ? null : { inputTokens: r.input, cachedInputTokens: r.cached, outputTokens: r.output };
    const note = partial || (!options.worker && options.auxiliary) ? '' : deniedNote(r.denied, options.language);
    const reply = note ? `${r.reply}${r.reply ? '\n\n' : ''}${note}` : r.reply;
    const c = r.checkpoint;
    return {
      ...r, changed: note && !options.worker ? reply !== api.replyPrefix(state, -1) : r.changed,
      error: r.object ? JSON.stringify(JSON.parse(r.error)).slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') : r.error,
      answer: { reply, usage, ...(r.model ? { models: [r.model] } : {}) },
      compactUsage: c.input < 0 ? undefined : { inputTokens: c.input, outputTokens: c.output, thinkingTokens: c.thinking, cacheReadTokens: c.cached },
    };
  }

  function deliver(all: string, out: Float64Array) {
    let pos = 0;
    const take = (width: number) => all.slice(pos, pos += width);
    for (let at = 4; at < out[0]; at += 12) {
      const kind = out[at], index = out[at + 1];
      const id = take(out[at + 2]), name = take(out[at + 3]), target = take(out[at + 4]);
      if (options.worker) {
        if (kind === 15 && index) options.answer?.(outcome().answer);
        if (kind === 19) options.activity?.({ id, title: target, tool: name, kind: workerKinds[index] });
        continue;
      }
      try {
        if (kind === 11) {
          if (id) options.event({ kind: 'thread', threadId: id });
          options.ready();
        } else if (kind === 12) options.event(replyEvent(state, index, id));
        else if (kind === 18) options.event({ kind: 'activity-dropped' });
        else if (kind === 13) {
          const called = name === 'call_mcp_tool' && target;
          const shown = called ? { kind: 'tool' as const, title: called, ...appToolActivityTitle(called) }
            : name === 'update_steps' ? agyPlan(target ? JSON.parse(target).steps : undefined) : agyToolActivity(name, target);
          const title = shown.title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
          const status = activityStatus[index];
          options.event({ kind: 'activity', activity: { ...shown, id, status, title, startedAt: new Date(out[at + 8]).toISOString(),
            ...(index ? { completedAt: new Date().toISOString() } : {}) } });
        }
      } catch { /* Ignore listener failures so the run can continue. */ }
    }
  }

  return {
    outcome, empty: () => api.agyEmpty(state),
    decline: () => withRecords(out => deliver(api.agyDecline(state, out), out)),
    attach(init: () => void, release: () => void) {
      function read(bytes: Buffer, end: boolean) {
        if (api.agyOverflow(state)) return;
        withRecords(out => {
          let from = 0;
          do {
            const all = api.agyFeed(state, bytes, from, Date.now(), end, out);
            from = out[1];
            if (out[0] > 4) {
              if (out[4] === 11) init(); else release();
              try { deliver(all, out); }
              catch (error) { if (from > 0) api.auxDefer(state, bytes, from); throw error; }
            }
            if (out[2] === 2) return;
            if (out[2]) throw new Error(`engine-events failed with code ${out[2]}`);
            if (from === -1) { from = 0; bytes = Buffer.alloc(0); } else if (!from) return;
          } while (true);
        });
      }
      return { push: (bytes: Buffer) => read(bytes, false), end: () => read(Buffer.alloc(0), true), get overflow() { return api.agyOverflow(state); } };
    },
  };
}
