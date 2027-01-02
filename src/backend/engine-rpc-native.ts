import type { Activity } from '../shared/contracts';
import { DELEGATION_ACTIVITY_OUTPUT_MAX, DELEGATION_ACTIVITY_TARGET_MAX } from '../shared/delegation-types';
import { wire } from '../shared/i18n/wire';
import { ACTIVITY_LIMIT, WORKER_PARTIAL_REPLY_MAX, type WorkerInput, type EngineInput, type ApprovalDecision } from './engine-contract';
import { providerRedactionForms } from './provider-accounts';
import { SECRET_APP_ACTION_FIELDS } from '../shared/requests/app-setting-actions';
import { type AcpTool, engineEvents, longLine, withRecords } from './engine-events-native';

export interface RpcChunks {
  session(): string | undefined;
  ignore(): boolean;
  message(body: string): void;
  thought?(body: string, title: string, trimmed: string, needsClip: boolean): void;
}

const chunkKinds: ReadonlySet<unknown> = new Set(['agent_message_chunk', 'agent_thought_chunk']);

export function rpcReader(acp: boolean, limit: number, handlers: RpcChunks & {
  raw(value: Record<string, unknown>): void;
  over(): void;
  failed(error: unknown): void;
}) {
  const api = engineEvents();
  const state = api.start(limit, 0, acp ? 4 : 3);
  const long = longLine();
  let session: string | undefined, ignore = false;
  function configure() {
    const id = handlers.session() ?? '', skip = handlers.ignore();
    if (id === session && skip === ignore) return false;
    api.configure(state, session = id, ignore = skip, !handlers.thought);
    return true;
  }

  /** again marks a line that was read once and is written anew. */
  function feed(bytes: Buffer, again = false): void {
    configure();
    withRecords(out => {
      let from = 0;
      do {
        const all = api.feed(state, bytes, from, 0, false, out);
        from = out[1];
        let pos = 0;
        const take = (width: number) => all.slice(pos, pos += width);
        for (let at = 4; at < out[0];) {
          const kind = out[at], count = out[at + 6];
          if (kind === 2) {
            at += 12;
            for (let i = 0; i < count; i++) {
              const part = take(out[at++]);
              try { if (!handlers.ignore()) handlers.message(part); } catch (e) { handlers.failed(e); }
            }
            continue;
          }
          const first = take(out[at + 2]);
          if (kind === 10) {
            const title = take(out[at + 3]), trimmed = take(out[at + 4]);
            try { if (!handlers.ignore()) handlers.thought?.(first, title, trimmed, !!out[at + 7]); } catch (e) { handlers.failed(e); }
          } else {
            const line = long.read(bytes, out, at, first);
            if (line !== undefined) {
              let value;
              try { value = JSON.parse(acp ? line : line.trim()); } catch { at += 12; continue; }
              // A repeated or escaped key can hide a chunk from the native reader. Written anew it has neither.
              if (!again && chunkKinds.has(value?.params?.update?.sessionUpdate)) {
                feed(Buffer.from(`${JSON.stringify(value)}\n`), true);
                at += 12;
                continue;
              }
              try { if (value && typeof value === 'object' && !Array.isArray(value)) handlers.raw(value); }
              catch (e) { handlers.failed(e); }
              const after = out[at + 9];
              if (configure() && after && after < bytes.length) { from = after; break; }
            }
          }
          at += 12;
        }
        if (out[2] === 2) {
          if (acp || !long.units() || long.units() > limit) handlers.over();
          return;
        }
        if (out[2]) throw new Error(`engine-events failed with code ${out[2]}`);
      } while (from);
    });
  }

  return {
    resetThought() { api.resetThought(state); },
    feed: (bytes: Buffer) => feed(bytes),
  };
}

// Keep full snapshots available to listeners. The unredacted turn can apply just the new
// fragment. A deep redaction copies only enumerable fields, so it always uses the full text.
export function replyEvent(state: object, end: number, delta: string, prefix = engineEvents().replyPrefix) {
  const event = { kind: 'reply' as const, get text() { return prefix(state, end); } };
  if (end > Buffer.byteLength(delta)) Object.defineProperty(event, 'replyDelta', { value: delta });
  return event;
}

const secretFields = Object.entries(SECRET_APP_ACTION_FIELDS).flatMap(([name, fields]) => fields.map(key => ({ name, key })));
export function acpDisplay(input: unknown) {
  return JSON.parse(engineEvents().acpDisplay(JSON.stringify(input), secretFields));
}

const json = (v: unknown): string => JSON.stringify(v) ?? '';
const str = (v: unknown): string => typeof v === 'string' ? v : '';
const parse = (value: string) => value ? JSON.parse(value) : undefined;
// JSON permits lone surrogates. Keep them distinct from U+FFFD in approval and tool maps
// across the UTF-8 boundary, and keep original UTF-16 lengths for the protocol limits.
const toolKey = (id: string) => id.startsWith('"') || /[\uD800-\uDFFF]/u.test(id) ? JSON.stringify(id) : id;
const iso = (ms: number) => new Date(ms).toISOString();

export function acpEarlier(row: AcpTool | null) {
  if (row == null) return undefined;
  return {
    kind: row.kind, content: parse(row.content), locations: parse(row.locations), rawInput: parse(row.raw),
    _meta: { kiro: parse(row.kiro), mcpToolIdentity: parse(row.identity), toolName: parse(row.metaTool), tool_name: parse(row.metaSnake), name: parse(row.metaName) },
  };
}

export function acpOutput(grok: boolean, event: EngineInput['onEvent'], worker = false, limit = 0) {
  const api = engineEvents();
  const state = api.acpStart(grok, worker, ACTIVITY_LIMIT, limit, DELEGATION_ACTIVITY_TARGET_MAX, DELEGATION_ACTIVITY_OUTPUT_MAX);
  const forms = () => grok ? providerRedactionForms() : [];
  function stream(kind: number, fallback: string, body = '', title = '', trimmed = '') {
    const r = api.acpStream(state, kind, body, title, trimmed, Date.now());
    if (r.row < 0) event({ kind: 'activity-dropped' });
    if (r.row > 0) event({ kind: 'activity', activity: {
      id: r.id, kind: 'reasoning', status: r.done ? 'completed' : 'running', title: r.title || fallback,
      ...(r.title ? {} : { titleI18n: wire('wireWork.activity.thinking') }), detail: r.detail,
      ...(r.truncated ? { truncated: true } : {}), startedAt: iso(r.started), ...(r.done ? { completedAt: new Date().toISOString() } : {}),
    } });
    if (r.end) event(replyEvent(state, r.end, r.delta, api.acpReply));
  }

  return {
    api, state, forms,
    dispatch(session: string, names: string[], relays: string[] = [], mode = '', shell = '') {
      api.gkDispatch(state, json(session), mode, shell, names, relays);
    },
    endRun: () => api.gkEnd(state),
    get dispatched() { return api.gkDispatched(state); },
    get stopping() { return api.gkStopping(state); },
    stop: (violation = false, session?: string) => api.gkStop(state, json(session), violation),
    judge: (answered: boolean, reason?: unknown) => api.gkJudge(state, answered, str(reason)),
    permission(params: Record<string, unknown>, id: string | undefined, info: {
      request?: string | number; name?: string; app?: string; command?: string; kind?: unknown; candidates?: string[];
      identity?: Record<string, unknown>; kiro?: Record<string, unknown>;
    }) {
      const request = json(info.request);
      const options = Array.isArray(params.options) ? params.options.map(option => ({
        kind: str(option?.kind), id: typeof option?.optionId === 'string' ? json(option.optionId) : '',
      })) : [];
      const step = api.gkPermission(state, {
        request, session: typeof params.sessionId === 'string' ? json(params.sessionId) : '', tool: toolKey(id ?? ''), width: id?.length ?? 0,
        commandWidth: info.command?.trim() ? info.command.length : 0, name: info.name ?? '', app: info.app ?? '', kind: str(info.kind),
        server: str(info.identity?.serverName), identity: str(info.identity?.toolName),
        priorServer: str(info.kiro?.mcpServerName), priorName: str(info.kiro?.toolName),
      }, options, info.candidates ?? []);
      return { ...step, answer: (decision: ApprovalDecision | 'error') => api.gkDecide(state, request, step.ticket, decision) };
    },
    message: (body: string) => stream(1, '생각', body),
    thought: (body: string, title: string, trimmed: string) => stream(2, '생각', body, title, trimmed),
    boundary: (end = false) => stream(end ? 4 : 3, '생각'),
    reply: () => api.acpReply(state, -1),
    partial: () => api.acpPartial(state, WORKER_PARTIAL_REPLY_MAX, forms()),
    changes() {
      const files = api.acpChanges(state);
      if (files.changes.length) event({ kind: 'changes', ...files });
    },
    earlier: (id: string) => api.acpTool(state, toolKey(id)),
    mask: (body: string) => api.acpMask(body, forms()),
    decide: (id: string, decision: number) => api.acpDecide(state, toolKey(id), decision),
    approved: (id: string) => !!(api.acpDecision(state, toolKey(id)) & 1),
    activity(activity: Activity, fresh = false) {
      const action = api.acpActivity(state, toolKey(activity.id), fresh);
      if (action < 0) event({ kind: 'activity-dropped' });
      if (action === 1) event({ kind: 'activity', activity });
    },
    update(u: Record<string, unknown>, extra: Partial<Parameters<typeof api.acpUpdate>[1]> = {}, issue?: { text: string; kind: string }) {
      const meta = (u._meta ?? {}) as Record<string, unknown>;
      const id = str(u.toolCallId);
      const batch = api.acpUpdate(state, {
        id: toolKey(id), idWidth: id.length, name: '', kind: str(u.kind), title: str(u.title), status: str(u.status),
        named: false, hasTitle: u.title !== undefined, titled: typeof u.title === 'string', hasKind: u.kind !== undefined, hasStatus: u.status !== undefined,
        raw: json(u.rawInput), content: grok ? '' : json(u.content), locations: grok ? '' : json(u.locations),
        kiro: json(meta.kiro), identity: json(meta.mcpToolIdentity), metaTool: json(meta.toolName), metaSnake: json(meta.tool_name), metaName: json(meta.name),
        parts: [], located: '', fallback: '', actionUrl: '', actionCode: '', output: '', mcp: '', exitCode: '',
        asks: false, search: false, variant: '', url: '', fetch: false, action: '', web: false, landed: '', http: '', ...extra,
      }, u.sessionUpdate === 'tool_call', Date.now(), issue?.text ?? '', issue?.kind === 'start');
      if (batch.row.id) batch.row.id = id;
      return batch;
    },
    worker(input: Pick<WorkerInput, 'onActivity'>, update: {
      id: string; kind: string; status: string; title?: string; target: string; action?: string;
      name?: string; unapproved?: string; output?: string; exitCode?: number; issue?: { text: string; kind: string };
    }, stop?: (launch: boolean, reason: string) => void) {
      const { id, kind, status, title, target, action = '', name, output = '', exitCode, issue } = update;
      const actions = api.acpWorker(state, {
        id: toolKey(id), idWidth: id.length, kind, action, title: title ?? '', titled: title != null, name: name ?? '', unapproved: update.unapproved ?? '', status, target, output, badExit: !!exitCode,
        activity: !!input.onActivity, issue: issue?.text ?? '', launch: issue?.kind === 'start', problem: !!issue, unknown: '알 수 없는 도구',
      }, Date.now(), forms());
      for (const r of actions) {
        if (r.state === 'launch' || r.state === 'unapproved') stop?.(r.state === 'launch', r.title);
        else input.onActivity?.({ id, title: r.title, kind: r.kind, tool: r.tool, state: r.state,
          ...(r.target ? { target: r.target } : {}), ...(r.state !== 'started' && exitCode != null ? { exitCode } : {}),
          ...(r.output ? { outputTail: r.output } : {}), ...(r.truncated ? { outputTruncated: true as const } : {}) });
      }
    },
  };
}
