// Service-independent run records for duplicate detection, engine dispatch and result save retries.
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { AppRequest, ChildResult, Delegation, RequestReceiptView, ResultFile, Session, Turn } from '../shared/contracts';
import type { DeliveryAttempt } from '../shared/delegation-types';
import { wire, WireError } from '../shared/i18n/wire';
import type { StoredReceipt } from './store';
import { identifier } from './requests/common';
import { percentDecodedPath } from './files';
import { fileKind } from '../shared/file-types';
import { RESULT_PRIORITY_KINDS } from '../shared/session-run';
import { CROSS_EDIT_LIMIT } from './checkpoint-size-policy';
import { samePath, withinPath } from './path-compare';
import { within } from './workspace';

/** Is holdKey a strict ancestor of ownKey? Exclude the same folder and descendants. within takes parent first. */
export function holdAbove(holdKey: string, ownKey: string): boolean { return within(holdKey, ownKey) && !within(ownKey, holdKey); }

/** Delivery attempts retained per delegation. Drop oldest first on overflow. */
const DELIVERY_ATTEMPTS_KEPT = 20;

/** Clear the delivery fingerprint (sent-context.ts) on engine compaction. Increment the request count for completed auto-compaction and return true when incremented so it can be saved immediately before shutdown. */
export function noteCompacted(sent: { markCompacted(session: Session, slot: string, turnId: string): void }, session: Session, slot: string, turn: Turn, done?: { preTokens?: number }): boolean {
  sent.markCompacted(session, slot, turn.id);
  if (done) turn.autoCompactions = [...(turn.autoCompactions ?? []), done];
  return Boolean(done);
}

/** Append an attempt to deliver a delegation result to the main model in a new history array. deliveredTurnId remains authoritative. */
export function recordDeliveryAttempt(item: Delegation, attempt: DeliveryAttempt): void {
  item.delivery = { attempts: [...(item.delivery?.attempts ?? []), attempt].slice(-DELIVERY_ATTEMPTS_KEPT) };
}

/** Identify correction and apply-result-only redeliveries before recording delivery. */
export function attemptExtra(item: Delegation, applyOnly?: ReadonlySet<string>): DeliveryAttempt['extra'] {
  if (item.deliveredTurnId && item.correctedAt !== undefined && item.correctionDeliveredTurnId === undefined) return 'correction';
  return applyOnly?.has(item.id) ? 'apply' : undefined;
}

/** Look up the conversation and delegation again after await to avoid stale objects. Return undefined if missing. */
export function currentDelegation(sessions: ReadonlyMap<string, Session>, sessionId: string, delegationId: string): { session: Session; item: Delegation } | undefined {
  const session = sessions.get(sessionId);
  const item = session?.delegations?.find(entry => entry.id === delegationId);
  return session && item ? { session, item } : undefined;
}

/** Initial result pending or correction (correctedAt) still undelivered after reporting an unknown outcome. */
export function deliveryPending(item: Delegation): boolean {
  // Never send results from delegations started by requests removed through message undo.
  if (item.deliveryCanceled) return false;
  return !item.deliveredTurnId || (item.correctedAt !== undefined && item.correctionDeliveredTurnId === undefined);
}

/** Record the carrying request in deliveredTurnId on first delivery. For corrections set correctionDeliveredTurnId, preserve prior delivery and return true. */
export function markDelivered(item: Delegation, turnId: string): boolean {
  if (!item.deliveredTurnId) { item.deliveredTurnId = turnId; return false; }
  if (item.correctedAt !== undefined && item.correctionDeliveredTurnId === undefined) { item.correctionDeliveredTurnId = turnId; return true; }
  return false;
}

/** Record the child result's delivery request ID and time. If already recorded, do nothing and return false. */
export function markChildDelivered(result: ChildResult, turnId: string, at: string): boolean {
  if (result.deliveredTurnId) return false;
  result.deliveredTurnId = turnId;
  result.deliveredAt = at;
  return true;
}

export function storedReceiptMatchesSend(receipt: StoredReceipt, text: string, attachmentIds: string[]): boolean {
  try {
    const payload = JSON.parse(receipt.canonicalPayload) as { text?: unknown; attachmentIds?: unknown };
    const ids = Array.isArray(payload.attachmentIds)
      ? payload.attachmentIds.filter((id): id is string => typeof id === 'string' && identifier.test(id)) : [];
    return typeof payload.text === 'string' && payload.text === text && JSON.stringify(ids) === JSON.stringify(attachmentIds);
  } catch { return false; }
}

/** Find original content by started request ID. Look inside merged requests for batched queue entries. */
export function receivedRequest(session: Session, id: string): { text: string; attachmentIds: string[] } | undefined {
  for (const turn of session.turns) {
    const part = turn.merged?.find(item => item.id === id);
    if (part) return { text: part.text, attachmentIds: part.attachmentIds ?? [] };
    if (turn.id === id && !turn.merged) return { text: turn.prompt, attachmentIds: (turn.attachments ?? []).map(file => file.id) };
  }
  return undefined;
}

export interface SendJudgeDeps {
  /** Throw for discarded IDs (service refuseDiscardedRequest). */
  refuseDiscarded(sessionId: string, requestId: string): void;
  /** Return undefined without a trust ID, otherwise the receipt row (store.readReceipt). */
  storedReceipt(requestId: string): StoredReceipt | null | undefined;
  /** Receipt row state (service receiptView(…).state). */
  receiptState(session: Session, receipt: StoredReceipt, requestId: string): RequestReceiptView['state'];
  /** Prepared receipt content (service preparedSendContent). */
  preparedContent(session: Session, preparedRequestId: string): { text: string; attachmentIds: string[] };
}

/** Check send before engine readiness. Return true for identical received requests (service returns current snapshot), false if execution is needed. Throw on different content. */
export function judgeSendBeforeRun(session: Session, request: Extract<AppRequest, { kind: 'send' }>, deps: SendJudgeDeps): boolean {
  const attachmentIds = request.attachmentIds ?? [];
  // Reject discarded IDs first even when the client omits preparedRequestId.
  deps.refuseDiscarded(session.id, request.requestId);
  const stored = deps.storedReceipt(request.requestId);
  if (stored && stored.sessionId === session.id && stored.state !== 'prepared') {
    if (!storedReceiptMatchesSend(stored, request.text, attachmentIds)) {
      throw new WireError(wire('wireRequests.receipt.sameIdOtherContent'), '같은 요청 번호에 다른 내용이나 첨부가 들어왔어.');
    }
    const state = deps.receiptState(session, stored, request.requestId);
    if (state !== 'absent' && state !== 'content-mismatch' && state !== 'prepared') return true;
  }
  if (request.preparedRequestId) {
    const prepared = deps.preparedContent(session, request.preparedRequestId);
    if (request.text !== prepared.text || JSON.stringify(attachmentIds) !== JSON.stringify(prepared.attachmentIds)) {
      throw new WireError(wire('wireRequests.receipt.preparedMismatch'), '준비된 접수 내용과 다르게 보내지 않았어.');
    }
  }
  const prior = receivedRequest(session, request.requestId);
  if (prior) {
    if (prior.text !== request.text || JSON.stringify(prior.attachmentIds) !== JSON.stringify(attachmentIds)) {
      throw new WireError(wire('wireRequests.receipt.sameIdOtherContent'), '같은 요청 번호에 다른 내용이나 첨부가 들어왔어.');
    }
    return true;
  }
  const queued = session.queue?.find(item => item.id === request.requestId);
  const steered = session.turns.flatMap(turn => turn.steers ?? []).find(steer => steer.id === request.requestId);
  if (queued || steered) {
    const ids = JSON.stringify((queued?.attachments ?? steered?.attachments ?? []).map(file => file.id));
    if ((queued?.text ?? steered!.text) !== request.text || ids !== JSON.stringify(attachmentIds)) {
      throw new WireError(wire('wireRequests.receipt.sameIdOtherContent'), '같은 요청 번호에 다른 내용이나 첨부가 들어왔어.');
    }
    return true;
  }
  return false;
}

/** Record dispatch, thread binding and included delegation deliveries just before sending to the engine. Return a rollback function for save failures. */
export function stampDispatched(session: Session, turn: Turn, engine: string, applyOnly?: ReadonlySet<string>): () => void {
  const threads = session.engineThreads;
  const at = new Date().toISOString();
  turn.dispatch = 'sent';
  turn.dispatchedAt = at;
  // This thread receives prior context, handoff and the current request.
  // For pending forks, wait for the new engine ID before advancing the last received request.
  session.engineThreads = { ...threads, [engine]: { ...threads?.[engine], ...(threads?.[engine]?.fork ? {} : { lastTurnId: turn.id }), lastEffort: turn.execution?.effort ?? null } };
  // Commit included delegation deliveries in the same save as dispatch.
  // When account recovery repeats previous delivery text, neither mark delivery nor consume corrections. Repeated requests use their own slot for chain delivery.
  const carried = turn.recovery?.kind === 'account' && turn.recovery.deliverySlot === engine ? [] : turn.delivery?.delegationIds ?? [];
  const delivered = (session.delegations ?? []).filter(item => carried.includes(item.id) && deliveryPending(item));
  const correctionIds = new Set<string>();
  // Save attempt history together and restore the exact prior history on rollback.
  const priorAttempts = new Map<Delegation, Delegation['delivery']>();
  for (const item of delivered) {
    const extra = attemptExtra(item, applyOnly);
    priorAttempts.set(item, item.delivery);
    recordDeliveryAttempt(item, { via: 'turn', turnId: turn.id, at, state: 'accepted', ...(extra ? { extra } : {}) });
    if (markDelivered(item, turn.id)) correctionIds.add(item.id);
  }
  // Commit child result delivery in the same save.
  const children = (session.childResults ?? []).filter(item => carried.includes(item.id) && markChildDelivered(item, turn.id, turn.dispatchedAt!));
  // Trim completed results to the limit at delivery too. Restore the untrimmed list on rollback.
  const keptResults = session.childResults;
  if (children.length && keptResults) session.childResults = pruneChildResults(keptResults, turn.id);
  return () => {
    turn.dispatch = 'pending';
    delete turn.dispatchedAt;
    for (const item of delivered) {
      if (correctionIds.has(item.id)) delete item.correctionDeliveredTurnId; else delete item.deliveredTurnId;
      const prior = priorAttempts.get(item);
      if (prior) item.delivery = prior; else delete item.delivery;
    }
    if (keptResults) session.childResults = keptResults;
    for (const item of children) { delete item.deliveredTurnId; delete item.deliveredAt; }
    if (threads) session.engineThreads = threads;
    else delete session.engineThreads;
  };
}

/** Delivered or canceled child results retained on the parent. Never remove undelivered results. */
const DELIVERED_KEPT = 50;

/**
 * Retain only the latest DELIVERED_KEPT delivered or canceled child results. Preserve all undelivered results and those just delivered by keepTurnId
 * because rollback on save failure makes them undelivered again. Return the same array if nothing needs removal.
 */
export function pruneChildResults(results: ChildResult[], keepTurnId?: string): ChildResult[] {
  const finished = results.filter(item => (item.deliveredTurnId && item.deliveredTurnId !== keepTurnId) || item.droppedAt);
  const cut = new Set(finished.slice(0, Math.max(0, finished.length - DELIVERED_KEPT)).map(item => item.id));
  return cut.size ? results.filter(item => !cut.has(item.id)) : results;
}

/** Copy concurrent edit notices from the in-memory request before retrying a save. Return undefined if absent. */
export function liveCrossEdits(turn: Turn | undefined): NonNullable<NonNullable<Turn['checkpoint']>['crossEdits']> | undefined {
  const live = turn?.checkpoint?.crossEdits;
  return live?.length ? structuredClone(live) : undefined;
}

/** Merge copies into the committed request up to the limit, deduplicating by conversation, request and kind. */
export function mergeCrossEdits(turn: Turn | undefined, lines: NonNullable<NonNullable<Turn['checkpoint']>['crossEdits']>): void {
  const slot = turn?.checkpoint;
  if (!slot) return;
  const merged = slot.crossEdits ??= [];
  for (const line of lines) {
    if (merged.length >= CROSS_EDIT_LIMIT) break;
    if (!merged.some(item => item.sessionId === line.sessionId && item.turnId === line.turnId && item.kind === line.kind)) merged.push(line);
  }
}

export interface CrossEditDeps { session(id: string): Session | undefined; pendingResult(key: string): boolean; save(next: Session): void; saveFailed(error: unknown): void; changed(sessionId: string): void }

/**
 * Rule out writes by a completed peer only if its progress shows exclusively reads, searches and text.
 * An unchanged before/after comparison misses files created and deleted in between.
 * Identify reads and searches by action (Claude reports command, ACP and Grok report tool). Keep candidates for unmarked tools, edits, plain commands, subtasks or empty/truncated logs.
 */
function wroteNothing(turn: Turn | undefined): boolean {
  if (!turn || turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping' || turn.changes?.length) return false;
  return Boolean(turn.activity?.length) && !turn.activityDropped && !turn.nativeAgents?.length && turn.activity!.every(item =>
    item.kind === 'note' || item.kind === 'reasoning' || item.kind === 'plan' || item.kind === 'notice' || item.kind === 'web-search' || ((item.kind === 'command' || item.kind === 'tool') && Boolean(item.action)));
}

/**
 * Report concurrent file changes after the final checkpoint and before releasing occupancy.
 * Record confirmed overlap (both) on both requests only when both have finished. Deduplicate by conversation, request and kind.
 */
export function noteCrossEdits(deps: CrossEditDeps, session: Session, turn: Turn): void {
  const slot = turn.checkpoint;
  if (!slot?.concurrent?.length) return;
  type Cross = NonNullable<NonNullable<Turn['checkpoint']>['crossEdits']>[number];
  const titleOf = (id: string): string => {
    const peer = deps.session(id);
    return peer ? (peer.title.trim().slice(0, 40).replace(/[\uD800-\uDBFF]$/, '') || '제목 없는 대화') : '지운 대화';
  };
  const has = (list: Cross[] | undefined, line: Cross) => !!list?.some(item => item.sessionId === line.sessionId && item.turnId === line.turnId && item.kind === line.kind);
  const add = (target: Turn, line: Cross): boolean => {
    const slotOf = target.checkpoint;
    if (!slotOf || has(slotOf.crossEdits, line) || (slotOf.crossEdits?.length ?? 0) >= CROSS_EDIT_LIMIT) return false;
    (slotOf.crossEdits ??= []).push(line);
    return true;
  };
  const split = (paths: string[]) => ({ paths: paths.slice(0, 5), ...(paths.length > 5 ? { more: paths.length - 5 } : {}) });
  const mine = new Set((turn.changes ?? []).map(item => item.path));
  // Trim display rows only. Preserve slot.concurrent, concurrentOverflow and peers for undo decisions.
  // Exclude ancestor and descendant locks with different keys because they belong to other repositories. Keep only matching keys.
  const sameKey = (key: string): boolean => !holdAbove(key, slot.key) && !holdAbove(slot.key, key);
  const unchanged = slot.changed === 'no' && !mine.size && !slot.files?.length;
  const seen = new Set<string>();
  // Exclude confirmed non-writers from possible changes. Keep command and terminal locks because they lack verifiable logs.
  const couldWrite = (item: NonNullable<typeof slot.concurrent>[number]): boolean => item.kind === 'command' || item.kind === 'terminal'
    || !wroteNothing(deps.session(item.sessionId)?.turns.find(entry => entry.id === item.holdId));
  let firstRequest: string | undefined;
  for (const item of slot.concurrent) {
    const id = `${item.sessionId}:${item.holdId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (item.kind === 'request' && sameKey(item.key) && couldWrite(item)) firstRequest ??= item.sessionId;
    const peer = deps.session(item.sessionId);
    // Always mark temporary conversations. The mobile app hides them by marker instead of name. Older records lack it, so only kind temporary is hidden.
    const tmp = item.temporary || peer?.temporary ? { temporary: true as const } : {};
    if (item.temporary || peer?.temporary) {
      if (unchanged || !sameKey(item.key)) continue;
      add(turn, { sessionId: item.sessionId, title: titleOf(item.sessionId), kind: 'temporary', ...tmp });
      continue;
    }
    if (item.kind === 'command' || item.kind === 'terminal') {
      if (unchanged || !sameKey(item.key)) continue;
      add(turn, { sessionId: item.sessionId, title: titleOf(item.sessionId), kind: item.kind, ...tmp });
      continue;
    }
    const peerTurn = peer?.turns.find(entry => entry.id === item.holdId);
    if (!peer || !peerTurn || peerTurn.status === 'running' || !peerTurn.checkpoint) continue;
    const theirs = new Set((peerTurn.changes ?? []).map(entry => entry.path));
    const common = [...mine].filter(path => theirs.has(path));
    if (!common.length) continue;
    add(turn, { sessionId: peer.id, turnId: peerTurn.id, title: titleOf(peer.id), kind: 'both', ...tmp, ...split(common) });
    const back: Cross = { sessionId: session.id, turnId: turn.id, title: session.title.trim().slice(0, 40).replace(/[\uD800-\uDBFF]$/, '') || '제목 없는 대화', kind: 'both', ...(session.temporary ? { temporary: true as const } : {}), ...split(common) };
    if (!has(peerTurn.checkpoint.crossEdits, back)) {
      const next = structuredClone(peer);
      const target = next.turns.find(entry => entry.id === peerTurn.id);
      if (target && add(target, back)) {
        // For peer results in pendingResults, keep notices in memory to avoid conflicting with retained files. Merge after save retry commits.
        // Immediately signal the peer request change for the view fingerprint cache revision. Completion handling only signals after an async wait.
        if (deps.pendingResult(`${peer.id}:${peerTurn.id}`)) { add(peerTurn, back); deps.changed(peer.id); }
        else {
          try { deps.save(next); add(peerTurn, back); deps.changed(peer.id); }
          catch (error) { deps.saveFailed(error); }
        }
      }
    }
  }
  if (slot.files?.some(file => file.uncertain)) {
    // Only matching locks qualify. Ancestor or descendant locks alone would falsely imply the same folder, so omit the row.
    const beside = slot.concurrent.filter(item => sameKey(item.key) && couldWrite(item));
    // If no concurrent request wrote files, clear the uncertainty dot too. Preserve delegation apply overlaps (source both).
    if (!slot.concurrentOverflow && !slot.concurrent.some(couldWrite)) for (const file of slot.files) if (file.source === 'observed') delete file.uncertain;
    const sessionId = firstRequest ?? beside[0]?.sessionId;
    if (sessionId) {
      const peerTurnId = beside.find(item => item.sessionId === sessionId && item.kind === 'request')?.holdId;
      add(turn, { sessionId, ...(peerTurnId ? { turnId: peerTurnId } : {}), title: titleOf(sessionId), kind: 'unsure', ...(deps.session(sessionId)?.temporary || slot.concurrent.some(entry => entry.sessionId === sessionId && entry.temporary) ? { temporary: true as const } : {}) });
    }
  }
  if (!slot.crossEdits?.length) delete slot.crossEdits;
}

/** Extract result file entries from reply text. */
export function mentionedFiles(reply: string, workDir: string | undefined, startedAt: number, noFolder?: boolean): ResultFile[] {
  const paths = [...reply.matchAll(/\]\((?:<([^>\n]+)>|([^\s)]+))\)|`([^`\n]+)`/g)]
    .map(match => (match[1] ?? match[2] ?? match[3]).replace(/:\d+(?::\d+)?$/, ''));
  // Skip the conversation workspace itself and existing directories. Keep paths when checks fail.
  // Require path syntax so snippets like "// checked" cannot match POSIX absolute paths.
  // POSIX requires a non-space, non-slash after "/". Windows drives require a non-space, non-separator after "C:\". Use isAbsolute for UNC.
  const pathShaped = (path: string): boolean => isAbsolute(path)
    && (/^\/[^\s/]/.test(path) || /^[A-Za-z]:[\\/][^\s\\/]/.test(path) || path.startsWith('\\\\'));
  // For missing paths require an extension on the last component to exclude routes like /api/users. Check existence and directory status with one statSync.
  const verdict = (path: string): 'folder' | 'file' | 'missing' | 'unknown' => {
    try { return statSync(path).isDirectory() ? 'folder' : 'file'; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR' ? 'missing' : 'unknown'; }
  };
  const hasExtension = (path: string): boolean => /\.[A-Za-z0-9]{1,10}$/.test(path.split(/[\\/]/).pop() ?? '');
  // Check each path once in order. Stop after collecting 100 non-directory paths, the result file limit.
  const files: string[] = [];
  let extra = 0;
  for (const path of new Set(paths)) {
    // Check at most 100 more candidates beyond 100, including failed checks.
    if (files.length >= 100 && (!(viewableResult(path) || path.includes('%')) || ++extra > 100)) continue;
    if (!pathShaped(path) || (workDir && samePath(path, workDir))) continue;
    const found = verdict(path);
    // Try percent decoding when the literal path is absent. Never query the filesystem for network locations.
    if (found === 'missing' && !/^[\\/]{2}/.test(path)) {
      const decoded = percentDecodedPath(path);
      if (decoded !== undefined && pathShaped(decoded) && !/^[\\/]{2}/.test(decoded) && !(workDir && samePath(decoded, workDir))) {
        const decodedFound = verdict(decoded);
        if (decodedFound === 'folder') continue;
        // On inconclusive checks (including filesystem rejection of %00), evaluate the literal path without trusting decoded text.
        if (decodedFound === 'file') {
          if (!files.includes(decoded)) files.push(decoded);
          continue;
        }
      }
    }
    if (found === 'folder' || (found === 'missing' && !hasExtension(path))) continue;
    if (!files.includes(path)) files.push(path);
  }
  // Also check plain absolute paths without backticks. Require an existing file and retry once after stripping a trailing Korean particle.
  const isFile = (path: string): boolean => { try { return statSync(path).isFile(); } catch { return false; } };
  const plain = [...reply.matchAll(/(?<=^|[\s(\[{（［「『:：])(?:(?<!(?<![A-Za-z])[A-Za-z]:)\/[^\s`'"<>()（）,，]+|[A-Za-z]:[\\/][^\s`'"<>()（）,，]+)/gm)]
    .map(match => match[0].replace(/[.,;:!?。、」』)]+$/, ''));
  const seen = new Set(files);
  for (const raw of new Set(plain)) {
    const candidates = [raw, raw.replace(/[가-힣]+$/, '')].filter((path, index) => path && (index === 0 || path !== raw));
    if (files.length >= 100 && (!candidates.some(viewableResult) || ++extra > 200)) continue;
    const path = candidates.find(item => pathShaped(item) && isFile(item));
    if (path && !seen.has(path)) { seen.add(path); files.push(path); }
  }
  // Folderless conversations lack checkpoints, so treat workspace files the same way. Promote files created or modified outside the workspace during this request to changed so they appear despite missing checkpoint coverage.
  const changedOutside = (path: string): boolean => {
    if (!workDir || !Number.isFinite(startedAt)) return false;
    try {
      const stat = statSync(path);
      return stat.isFile() && (noFolder || !withinPath(workDir, path)) && stat.mtimeMs >= startedAt;
    } catch { return false; }
  };
  return files.map(path => ({ path, source: changedOutside(path) ? 'changed' : 'mentioned' }));
}

const RESULT_FILE_LIMIT = 100;
const viewableResult = (path: string): boolean => RESULT_PRIORITY_KINDS.includes(fileKind(path));
/**
 * Merge one result entry, preferring changed for matching paths. At the 100-entry limit, make room for visible outputs (changes, images and documents)
 * by removing one merely mentioned ordinary file from the end.
 */
/** Merge only absolute paths within the length limit, preserving order. */
export function mergeResultFiles(list: ResultFile[], files: ResultFile[], pathMax: number): void {
  for (const file of files) if (file.path.length <= pathMax && isAbsolute(file.path)) mergeResultFile(list, file);
}
export function mergeResultFile(list: ResultFile[], file: ResultFile): void {
  const existing = list.find(item => item.path === file.path);
  if (existing) { if (file.source === 'changed') existing.source = 'changed'; return; }
  if (list.length < RESULT_FILE_LIMIT) { list.push(file); return; }
  if (file.source !== 'changed' && !viewableResult(file.path)) return;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index].source === 'mentioned' && !viewableResult(list[index].path)) { list[index] = file; return; }
  }
}
