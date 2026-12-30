import { randomBytes, timingSafeEqual } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { EngineApproval, EngineInput, SteerRequest, SteerOutcome } from './engine-contract';
import { wire, wireLocal } from '../shared/i18n/wire';

// agy 1.6.5 writes with write_file and edit_file (target in Path). Earlier versions use the other names (target in TargetFile).
const fileTools = ['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'];
export const agyToolMatcher = `^(run_command|${fileTools.join('|')})$`;

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
function decode(value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('"')) {
    try { return JSON.parse(value); } catch { /* Keep the original text. */ }
  }
  return value;
}
function string(value: unknown): string { return typeof value === 'string' ? value : ''; }
function inside(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  return rest !== '' && rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest);
}

function approval(input: Fields, project: string, signal: AbortSignal): EngineApproval | undefined {
  const call = fields(input.toolCall);
  const itemId = string(call.id);
  const tool = string(call.name);
  const args = Object.fromEntries(Object.entries(fields(call.args)).map(([key, value]) => [key, decode(value)]));
  if (!itemId || itemId.length > 200) return;
  if (tool === 'run_command') {
    if (args.Cwd != null && typeof args.Cwd !== 'string') return;
    const command = string(args.CommandLine);
    if (!command.trim() || command.length > 65536) return;
    return { kind: 'command', command, itemId, signal, cwd: resolve(project, string(args.Cwd)) };
  }
  // Read only the argument the tool writes to, so an extra one cannot name a different path for approval.
  const target = string(tool === 'write_file' || tool === 'edit_file' ? args.Path : args.TargetFile);
  if (!fileTools.includes(tool) || !target.trim() || target.includes('\0') || target.split(/[\\/]/).includes('..')) return;
  const path = resolve(project, target);
  const change = tool === 'write_to_file' ? args.CodeContent : tool === 'write_file' ? args.Content : tool === 'multi_replace_file_content'
    ? args.ReplacementChunks : tool === 'edit_file' ? args.Edits ?? { Target: args.Target, Replacement: args.Replacement }
      : { StartLine: args.StartLine, EndLine: args.EndLine, TargetContent: args.TargetContent, ReplacementContent: args.ReplacementContent };
  const body = typeof change === 'string' ? change : JSON.stringify(change);
  if (body === undefined) return;
  const summary = body.length > 60000 ? body.slice(0, 60000).replace(/[\uD800-\uDBFF]$/, '') + '…' : body;
  // agy also takes forms such as a file:// URI, which resolve() reads as a name inside the project.
  // Only a plain absolute path can be judged by its place. Anything else is shown as written and asked.
  const plain = isAbsolute(target);
  return { kind: 'file-change', itemId, signal, cwd: project, details: `${tool} ${plain ? path : target}\n${summary}`, ...(plain ? { targets: { tool, paths: [path] } } : {}) };
}

async function readRequest(req: IncomingMessage): Promise<Fields> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) throw new RangeError();
    chunks.push(chunk);
  }
  return fields(JSON.parse(Buffer.concat(chunks).toString()));
}

type HookInput = Pick<EngineInput, 'signal' | 'projectPath' | 'onEvent' | 'textLanguage'> & Partial<Pick<EngineInput, 'onApproval'>> & {
  /** Text agy receives for a mid-run message, with attachments listed by path. Undefined when it cannot open one of them. */
  steerText: (request: SteerRequest) => string | undefined;
};

export async function startAgyHooks(home: string, input: HookInput) {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(token);
  const flag = join(home, '.gemini', 'config', `lair-steer-${randomBytes(16).toString('hex')}`);
  const queue: SteerRequest[] = [];
  const pending = new Set<AbortController>();
  let closed = false;

  function drain(kind: 'steered' | 'steer-cancelled') {
    const batch = queue.splice(0);
    try { unlinkSync(flag); } catch { /* Missing or already empty on the next call. */ }
    for (const { id } of batch) {
      try { input.onEvent({ kind, id }); } catch { /* Continue sending the remaining notifications. */ }
    }
    return batch;
  }
  async function steer(request: SteerRequest): Promise<SteerOutcome> {
    const text = input.steerText(request);
    if (!closed && text?.trim()) {
      try {
        if (!queue.length) writeFileSync(flag, '', { flag: 'wx', mode: 0o600 });
        queue.push({ id: request.id, text });
        return { kind: 'accepted' };
      } catch { /* Defer to the next request. */ }
    }
    return { kind: 'rejected', sent: false, reason: wireLocal(wire('wireEngine.agy.steerDeferred'), '', input.textLanguage) };
  }

  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      if (req.method !== 'POST' || req.url !== '/') { res.writeHead(404).end(); return; }
      const body = await readRequest(req);
      const supplied = Buffer.from(string(body.token));
      if (closed || res.destroyed || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        res.writeHead(403).end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      const eventInput = fields(body.input);
      if (eventInput.hookEventName !== undefined && eventInput.hookEventName !== body.event) {
        res.writeHead(400).end();
        return;
      }
      if (body.event === 'PreInvocation') {
        const batch = drain('steered');
        res.end(JSON.stringify(batch.length ? { injectSteps: batch.map(item => ({ userMessage: item.text })) } : {}));
        return;
      }
      const request = body.event === 'PreToolUse' && approval(eventInput, input.projectPath, controller.signal);
      if (!request || !input.onApproval) { res.writeHead(400).end(); return; }
      // agy keeps its plans and reports in a folder of its own per conversation. Writing there does not touch the user's files.
      const artifacts = string(eventInput.artifactDirectoryPath);
      if (artifacts && request.targets && request.targets.paths.every(path => inside(artifacts, path))) {
        res.end(JSON.stringify({ decision: 'auto_approve' }));
        return;
      }
      pending.add(controller);
      const decision = await input.onApproval(request);
      if (!controller.signal.aborted) res.end(JSON.stringify(decision === 'accept'
        ? { decision: 'auto_approve' } : { decision: 'deny', reason: 'The user declined.' }));
    } catch {
      if (!res.destroyed) res.writeHead(500).end();
    } finally {
      pending.delete(controller);
      res.off('close', abort);
    }
  });
  function stop() {
    if (closed) return;
    closed = true;
    input.signal.removeEventListener('abort', stop);
    server.close();
    server.closeAllConnections();
    for (const controller of pending) controller.abort();
    pending.clear();
    drain('steer-cancelled');
  }
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      server.on('error', stop);
      ready();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string' || input.signal.aborted) { stop(); return; }
  input.signal.addEventListener('abort', stop, { once: true });
  const url = `http://127.0.0.1:${address.port}/`;
  // Full access still accepts follow-ups but exits the tool wrapper immediately.
  const env: NodeJS.ProcessEnv = { LAIR_AGY_STEER_FLAG: flag, ...(input.onApproval
    ? { LAIR_AGY_HOOK_URL: url, LAIR_AGY_HOOK_TOKEN: token }
    : { LAIR_AGY_STEER_URL: url, LAIR_AGY_STEER_TOKEN: token }) };
  return { env, steer, stop };
}
