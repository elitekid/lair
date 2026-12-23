// Convert one conversation file from the legacy app into a new app conversation.
// Keep the source read-only. Count skipped progress records and canceled inputs hidden by the legacy UI. Copy attachments when found.
// Otherwise append their display and stored names to the prompt.
import { randomUUID } from 'node:crypto';
import { lstat, readFile, stat } from 'node:fs/promises';
import type { FileAccess } from './files';
import { ATTACHMENTS_PER_REQUEST } from './session-run';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Attachment, ResultFile, Session, Steer, Turn, Usage } from '../shared/contracts';
import { splitReply } from '../logic/reply-blocks';
import { PATH_MAX } from './input-limits';
import { wire, wireLocal, WireError } from '../shared/i18n/wire.js';
import type { InstructionLanguage } from '../shared/engine-text';

export interface LairConversion {
  session: Session;
  /** Original attachments. Copy or retain names only, then attach via finishLairAttachments. */
  attachments: LairAttachmentRef[];
  toolEvents: number;
  /** Interruptions kept as extra instructions, hidden canceled inputs skipped and delegation notices reduced to their first line. */
  steers: number;
  hiddenInputs: number;
  notices: number;
}

/** Original attachment. stored is the filename from a recognized legacy /uploads/ URL. note is the text used when retaining only names. */
export interface LairAttachmentRef {
  /** Destination request and, for attachments on interruptions, the corresponding extra instruction. */
  turn: Turn;
  steer?: Steer;
  name: string;
  stored?: string;
  note: string;
  /** Original message timestamp used as the copy's attachment time. */
  at: string;
}

type RecordValue = Record<string, unknown>;
interface Totals { input: number; cached: number | null; output: number }

/** Extra instruction text limit matching store.ts validation. Longer interruptions become new requests. */
const STEER_LIMIT = 50_000;
// Use the caller's app reply language for text persisted in imported conversations. The backend has no UI language.
const attachmentHeader = (language: InstructionLanguage) => wireLocal(wire('wireExtra.import.attachmentHeader'), '첨부했던 파일(운영 Lair에서 가져옴, 내용은 가져오지 않음. 보관 이름의 실물은 운영 Lair 저장소의 data/uploads 폴더에 있음):', language);
const missingHeader = (language: InstructionLanguage) => wireLocal(wire('wireExtra.import.missingHeader'), '첨부했던 파일(운영 Lair에서 가져옴, 실물을 가져오지 못해 이름만 남김):', language);
const steerCopied = (language: InstructionLanguage) => wireLocal(wire('wireExtra.import.steerCopied'), '함께 보낸 파일(사본은 이 요청의 첨부에 있음):', language);

function object(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function firstLine(value: string | undefined, maximum: number): string {
  return (value ?? '').split('\n').find(line => line.trim())?.trim().slice(0, maximum).replace(/[\uD800-\uDBFF]$/, '') ?? '';
}

/** Message body as a string or text parts. Retain only the type of non-text parts. */
function bodyOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(item => {
    if (typeof item === 'string') return item;
    const part = object(item);
    if (!part) return '';
    if (typeof part.text === 'string') return part.text;
    return typeof part.type === 'string' ? `[${part.type}]` : '';
  }).filter(Boolean).join('\n');
}

function timeOf(value: unknown, fallback: string): string {
  const parsed = typeof value === 'string' || typeof value === 'number' ? new Date(value) : undefined;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : fallback;
}

function decoded(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** Extract the stored filename from a legacy /uploads/ URL. Skip attachments lacking both name and path. */
function attachmentRef(value: unknown, language: InstructionLanguage): Omit<LairAttachmentRef, 'turn' | 'steer' | 'at'> | undefined {
  if (typeof value === 'string') return { name: value, note: value };
  const file = object(value);
  if (!file) return undefined;
  const name = [file.name, file.filename, file.originalName, file.fileName].find(item => typeof item === 'string') as string | undefined;
  const url = text(file.url);
  if (url?.startsWith('/uploads/')) {
    const stored = decoded(url.slice('/uploads/'.length));
    return { name: name ?? stored, stored, note: wireLocal(wire('wireExtra.import.storedNote', { name: name ?? stored, stored }), `${name ?? stored} · 운영 Lair 보관 이름 ${stored}`, language) };
  }
  const path = [file.path, file.filePath, url].find(item => typeof item === 'string') as string | undefined;
  if (name && path) return { name, note: `${name} (${path})` };
  const only = name ?? path;
  return only ? { name: only, note: only } : undefined;
}

/** Extract a reply file path, unwrapping legacy file URLs (/api/file?path=…). */
function resultPath(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const file = object(value);
  if (!file) return undefined;
  const direct = [file.path, file.filePath].find(item => typeof item === 'string') as string | undefined;
  if (direct) return direct;
  const url = text(file.url);
  return url?.startsWith('/api/file?') ? new URLSearchParams(url.slice('/api/file?'.length)).get('path') ?? undefined : undefined;
}

/** Keep up to 100 absolute reply file paths, including files now missing. */
function resultFilesOf(value: unknown): ResultFile[] {
  if (!Array.isArray(value)) return [];
  const paths = value.map(resultPath)
    .filter((path): path is string => typeof path === 'string' && isAbsolute(path) && !path.includes('\0') && path.length <= PATH_MAX);
  return [...new Set(paths)].slice(0, 100).map(path => ({ path, source: 'mentioned' as const }));
}

/** Cumulative Codex values ({inputTokens, cachedInputTokens, outputTokens}). */
function totalsOf(value: unknown): Totals | undefined {
  const total = object(value);
  const input = count(total?.inputTokens);
  const output = count(total?.outputTokens);
  if (!total || input === undefined || output === undefined) return undefined;
  return { input, output, cached: count(total.cachedInputTokens) ?? null };
}

/** Claude usage. Include cache writes and reads in input and track cache reads separately. */
function claudeUsage(usage: RecordValue): Usage | undefined {
  if (count(usage.input_tokens) === undefined && count(usage.output_tokens) === undefined) return undefined;
  const cached = count(usage.cache_read_input_tokens) ?? 0;
  return { inputTokens: (count(usage.input_tokens) ?? 0) + (count(usage.cache_creation_input_tokens) ?? 0) + cached, cachedInputTokens: cached,
    outputTokens: count(usage.output_tokens) ?? 0 };
}

function addUsage(a: Usage | null, b: Usage): Usage {
  if (!a) return b;
  return { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: a.cachedInputTokens === null || b.cachedInputTokens === null ? null : a.cachedInputTokens + b.cachedInputTokens };
}

function modelsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(item => object(item)?.model).filter((model): model is string => typeof model === 'string' && model.length <= 200);
}

/**
 * Convert a legacy conversation in original message order. Create one request per user message and join subsequent assistant messages
 * into its reply. Attach earlier assistant messages to an empty prompt. Use the title shown by the legacy UI.
 */
export function convertLairSession(raw: unknown, options: { projectPath: string; now: string; title?: string; language: InstructionLanguage }): LairConversion {
  const { language } = options;
  const source = object(raw);
  if (!source) throw new WireError(wire('wireExtra.import.notConversation'), '대화 파일 모양이 아니야.');
  const id = typeof source.id === 'string' && source.id.length <= 200 ? source.id : '';
  if (!id) throw new WireError(wire('wireExtra.import.noId'), '대화 번호가 없어.');
  if (!Array.isArray(source.messages)) throw new WireError(wire('wireExtra.import.noMessages'), '메시지 목록이 없어.');
  const messages = source.messages as unknown[];
  const createdAt = timeOf(source.createdAt, options.now);
  const updatedAt = timeOf(source.updatedAt, createdAt);
  // Match legacy ordering by latest user or reply timestamp. Migration changed many modification times together, which would reorder folders and favorites.
  // Preserve original modification times in import provenance.
  let lastConversation = Number.NEGATIVE_INFINITY;
  for (const item of messages) {
    const message = object(item);
    if (message?.role !== 'user' && message?.role !== 'assistant') continue;
    const raw = message.timestamp || message.createdAt;
    const at = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
    if (Number.isFinite(at) && at >= lastConversation) lastConversation = at;
  }
  const listedAt = Number.isFinite(lastConversation) ? new Date(lastConversation).toISOString() : updatedAt;
  const counts = { toolEvents: 0, steers: 0, hiddenInputs: 0, notices: 0 };
  const attachments: LairAttachmentRef[] = [];
  // As in the legacy UI, retain user input immediately before a canceled reply even if the input is marked canceled.
  const kept = new Set<number>();
  messages.forEach((item, index) => {
    if (object(item)?.cancelledStub !== true) return;
    for (let before = index - 1; before >= 0; before--) {
      if (object(messages[before])?.role === 'user') { kept.add(before); break; }
    }
  });
  const turns: Turn[] = [];
  const questions = new Map<string, Turn>();
  const unknownUsage = new Set<Turn>();
  let totals: Totals | undefined;
  let current: Turn | undefined;
  const open = (at: string, prompt: string): Turn => {
    const turn: Turn = { id: randomUUID(), prompt, reply: '', status: 'completed', progress: '', usage: null, createdAt: at, completedAt: at,
      dispatch: 'sent', dispatchedAt: at };
    turns.push(turn);
    return turn;
  };
  const append = (turn: Turn, body: string) => { turn.reply = turn.reply ? `${turn.reply}\n\n${body}` : body; };
  // Per-message usage is undefined when absent and null when the request share is unknown. As in current Codex runs,
  // subtract the previous cumulative value for each request. Treat decreases as unknown.
  const usageOf = (value: unknown): Usage | null | undefined => {
    const usage = object(value);
    if (!usage) return undefined;
    const total = totalsOf(usage.total) ?? totalsOf(object(usage.original)?.total);
    if (total) {
      const base = totals ?? { input: 0, cached: 0, output: 0 };
      totals = total;
      if (total.input < base.input || total.output < base.output || (total.cached !== null && base.cached !== null && total.cached < base.cached)) return null;
      return { inputTokens: total.input - base.input, outputTokens: total.output - base.output,
        cachedInputTokens: total.cached === null || base.cached === null ? null : total.cached - base.cached };
    }
    const inner = object(usage.usage) ?? usage;
    const input = count(inner.inputTokens);
    const output = count(inner.outputTokens);
    if (input !== undefined && output !== undefined) return { inputTokens: input, outputTokens: output, cachedInputTokens: count(inner.cachedInputTokens) ?? null };
    return claudeUsage(inner);
  };
  messages.forEach((item, index) => {
    const message = object(item);
    if (!message) return;
    const at = timeOf(message.timestamp ?? message.createdAt, current?.completedAt ?? createdAt);
    const body = bodyOf(message.content);
    if (message.role === 'user') {
      if (message.cancelled === true && !kept.has(index)) { counts.hiddenInputs++; return; }
      const refs = (Array.isArray(message.attachments) ? message.attachments : []).map(item => attachmentRef(item, language))
        .filter((ref): ref is Omit<LairAttachmentRef, 'turn' | 'steer' | 'at'> => Boolean(ref));
      const prompt = body.trim();
      // Append attachment text after copy outcomes are known (finishLairAttachments). Allow more space than retaining every attachment by name when estimating instruction length.
      const longest = refs.length ? prompt.length + 200 + refs.reduce((sum, ref) => sum + ref.note.length + ref.name.length + 50, 0) : prompt.length;
      const parent = typeof message.progressParentQuestionId === 'string' ? questions.get(message.progressParentQuestionId) : undefined;
      let steer: Steer | undefined;
      if (current && parent === current && longest <= STEER_LIMIT) {
        steer = { id: randomUUID(), text: prompt, createdAt: at, status: 'delivered' };
        (current.steers ??= []).push(steer);
        counts.steers++;
      } else current = open(at, prompt);
      const turn = current;
      attachments.push(...refs.map(ref => ({ ...ref, turn, ...(steer ? { steer } : {}), at })));
      if (typeof message.id === 'string') questions.set(message.id, current);
      return;
    }
    if (message.role !== 'assistant') return;
    current ??= open(at, '');
    if (message.agent === 'deleg-notify') {
      const line = firstLine(body, 300);
      if (line) { append(current, wireLocal(wire('wireExtra.import.notice', { line }), `> 위임 알림: ${line}`, language)); counts.notices++; }
      return;
    }
    const parsed = body.includes('<<<') ? splitReply(body) : { body, suggestions: [] };
    const reply = parsed.body.trim();
    if (reply) append(current, reply);
    const own = Array.isArray(message.suggestions) ? message.suggestions : [];
    const suggestions = (own.length ? own : parsed.suggestions)
      .filter((suggestion): suggestion is string => typeof suggestion === 'string' && Boolean(suggestion.trim()) && suggestion.length <= 200).slice(0, 3);
    if (suggestions.length) current.suggestions = suggestions;
    if (message.cancelledStub === true) {
      current.status = message.stubReason === 'error' ? 'failed' : 'interrupted';
      current.error = current.status === 'failed'
        ? wireLocal(wire('wireExtra.import.failedRequest'), '운영 Lair에서 오류로 끝난 요청이야. 자세한 이유는 기록에 없어.', language)
        : wireLocal(wire('wireExtra.import.stoppedRequest'), '운영 Lair에서 멈춘 요청이야.', language);
    } else if (reply) {
      current.status = 'completed';
      delete current.error;
    }
    current.completedAt = at > current.createdAt ? at : current.createdAt;
    const usage = usageOf(message.usage);
    if (usage === null) unknownUsage.add(current);
    else if (usage) current.usage = addUsage(current.usage, usage);
    counts.toolEvents += Array.isArray(message.toolEvents) ? message.toolEvents.length : 0;
    const files = resultFilesOf(message.files);
    if (files.length) {
      const known = new Set((current.resultFiles ?? []).map(file => file.path));
      current.resultFiles = [...(current.resultFiles ?? []), ...files.filter(file => !known.has(file.path))].slice(0, 100);
    }
    const models = modelsOf(message.modelSegments);
    if (models.length) current.engineModels = [...new Set([...(current.engineModels ?? []), ...models])].slice(0, 8);
  });
  for (const turn of unknownUsage) turn.usage = null;
  const title = firstLine(options.title, 80) || firstLine(text(source.title), 80) || wireLocal(wire('wireExtra.import.defaultTitle'), '가져온 대화', language);
  const session: Session = { id: randomUUID(), title, customTitle: true, projectPath: options.projectPath, engine: 'claude', model: 'default',
    createdAt, updatedAt: listedAt, seenAt: options.now, turns,
    importedFrom: { source: 'lair', id, updatedAt, importedAt: options.now } };
  return { session, attachments, ...counts };
}

/**
 * Attach outcomes in refs order. Each outcome is a copied attachment or a reason for retaining only names (absent if no attachment folder was selected).
 * Attach copies to their requests and mention names in any associated extra instructions. For remaining items append both display and stored names
 * to the prompt or extra instruction.
 */
export function finishLairAttachments(refs: LairAttachmentRef[], outcomes: Array<Attachment | string | undefined>, chosen: boolean, language: InstructionLanguage): void {
  const owners = new Map<Turn | Steer, { copied: string[]; notes: string[] }>();
  refs.forEach((ref, index) => {
    const outcome = outcomes[index];
    const key = ref.steer ?? ref.turn;
    const owner = owners.get(key) ?? { copied: [], notes: [] };
    owners.set(key, owner);
    if (outcome && typeof outcome === 'object') {
      (ref.turn.attachments ??= []).push(outcome);
      if (ref.steer) owner.copied.push(`- ${ref.name}`);
    } else owner.notes.push(`- ${ref.note}${outcome ? ` (${outcome})` : ''}`);
  });
  for (const [owner, { copied, notes }] of owners) {
    const lines = [...(copied.length ? ['', steerCopied(language), ...copied] : []), ...(notes.length ? ['', chosen ? missingHeader(language) : attachmentHeader(language), ...notes] : [])];
    if (!lines.length) continue;
    if ('prompt' in owner) owner.prompt = [owner.prompt, ...lines].join('\n').trim();
    else owner.text = [owner.text, ...lines].join('\n').trim();
  }
}

/** Wait for the earlier file's final outcome for the same source. Prepare only independent copies concurrently. */
export async function* prepareLairImport(root: string, files: Array<{ file: string; size: number }>, deps: {
  projectPath: string;
  uploads: string | null;
  imported: ReadonlySet<string>;
  removed: ReadonlySet<string>;
  language: () => InstructionLanguage;
  copy: FileAccess['importLairCopies'];
}) {
  const { projectPath, uploads, imported } = deps;
  // As in the legacy UI, the title file beside the conversation folder overrides the conversation file title.
  const titles = new Map<string, string>();
  try {
    const file = join(dirname(root), 'session-titles.json');
    const raw: unknown = (await stat(file)).size <= 20 * 1024 * 1024 ? JSON.parse(await readFile(file, 'utf8')) : undefined;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [id, value] of Object.entries(raw)) {
        const title = typeof value === 'string' ? value : (value as { title?: unknown } | null)?.title;
        if (typeof title === 'string' && title.trim()) titles.set(id, title);
      }
    }
  } catch { /* Use the conversation title if the title file is missing. */ }
  for (let from = 0; from < files.length;) {
    // Avoid loading several large JSON files into memory at once.
    let end = from + 1;
    let bytes = files[from].size;
    while (end < files.length && end - from < 4 && bytes + files[end].size <= 32 * 1024 * 1024) {
      bytes += files[end++].size;
    }
    const batch = files.slice(from, end);
    const reads = await Promise.allSettled(batch.map(async ({ file }) => {
      const raw = JSON.parse(await readFile(join(root, file), 'utf8')) as unknown;
      return { raw, sourceId: (raw as { id?: unknown })?.id };
    }));
    // Allow later imports from the same source if saving the earlier file failed.
    while (reads.length) {
      const seen = new Set<string>();
      const repeat = reads.findIndex(read => {
        if (read.status !== 'fulfilled' || typeof read.value.sourceId !== 'string') return false;
        if (seen.has(read.value.sourceId)) return true;
        seen.add(read.value.sourceId);
        return false;
      });
      const ready = await Promise.allSettled(reads.splice(0, repeat < 0 ? reads.length : repeat).map(async read => {
        if (read.status === 'rejected') throw read.reason;
        const { raw, sourceId } = read.value;
        if (typeof sourceId === 'string' && imported.has(sourceId)) return 'skipped';
        if (typeof sourceId === 'string' && deps.removed.has(sourceId)) return 'removed';
        const converted = convertLairSession(raw, { projectPath, now: new Date().toISOString(), language: deps.language(),
          title: typeof sourceId === 'string' ? titles.get(sourceId) : undefined });
        const session = converted.session;
        session.instructionLanguage = deps.language();
        const plan = await lairAttachmentPlan(converted.attachments, uploads, deps.language());
        const sources = plan.flatMap((item, index) => item.path
          ? [{ index, path: item.path, name: converted.attachments[index].name, createdAt: converted.attachments[index].at }] : []);
        const copies = uploads && sources.length ? await deps.copy(session.id, uploads, sources) : undefined;
        return { converted, plan, sources, copies };
      }));
      for (const item of ready) yield { file: files[from++].file, item };
    }
  }
}

/**
 * Resolve a file to copy or a reason to keep only names per attachment. Leave all empty without a selected attachment folder. Accept only bare stored filenames
 * and regular files directly inside the folder, excluding links. Keep only names beyond 16 attachments per request.
 */
export async function lairAttachmentPlan(refs: LairAttachmentRef[], uploads: string | null, language: InstructionLanguage): Promise<Array<{ path?: string; reason?: string }>> {
  const used = new Map<Turn, number>();
  const plan: Array<{ path?: string; reason?: string }> = [];
  for (const ref of refs) {
    if (!uploads) { plan.push({}); continue; }
    const stored = ref.stored;
    if (!stored) { plan.push({ reason: wireLocal(wire('wireExtra.import.noStored'), '보관 위치를 모름', language) }); continue; }
    if (stored.length > 255 || stored !== basename(stored) || stored.startsWith('.') || /[\\/\0]/.test(stored)) {
      plan.push({ reason: wireLocal(wire('wireExtra.import.badStored'), '보관 이름이 올바르지 않음', language) });
      continue;
    }
    const count = used.get(ref.turn) ?? ref.turn.attachments?.length ?? 0;
    if (count >= ATTACHMENTS_PER_REQUEST) { plan.push({ reason: wireLocal(wire('wireExtra.import.overLimit', { limit: ATTACHMENTS_PER_REQUEST }), `요청당 첨부 ${ATTACHMENTS_PER_REQUEST}개를 넘음`, language) }); continue; }
    const path = join(uploads, stored);
    try {
      if (!(await lstat(path)).isFile()) { plan.push({ reason: wireLocal(wire('wireExtra.import.notFile'), '일반 파일이 아님', language) }); continue; }
    } catch (error) {
      plan.push({ reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? wireLocal(wire('wireExtra.import.noFile'), '실물 없음', language) : wireLocal(wire('wireExtra.import.unreadable'), '읽지 못함', language) });
      continue;
    }
    used.set(ref.turn, count + 1);
    plan.push({ path });
  }
  return plan;
}
