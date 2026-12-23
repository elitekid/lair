// Manage shared memory for requests, including pinning, text reconstruction, candidates, automatic saves, recovery and the per-request memoryPins map.
// Access service state only through narrowly scoped deps calls without importing the service.
import { createHash } from 'node:crypto';
import { localLightRun, type ProviderLink } from './local-context';
import { threadSlot } from '../logic/records';
import { pickContextBlocks } from './sent-context';
import type { EngineId, CommonMemoryScope, MemoryCandidate, Project, Session, Snapshot, Turn } from '../shared/contracts';
import type { NewChatPreview } from '../shared/rules-types';
import type { CommonMemoryTables } from './common-memory-store';
import { candidateUsageKey, type CommonMemoryRequests } from './requests/common-memory';
import type { AppSettings } from './store';
import { CANDIDATE_LINE, COMMON_MEMORY_LIMITS, MEMORY_CANDIDATES_MAX, memoryChars, normalizeMemoryText, sensitiveReason } from '../shared/common-memory';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { message } from './requests/common';
import { wireReason } from './wire-reason';
import { parseExpiry, withExpiryNote } from './expiry';

/** The service constructor supplies arrow wrappers for just the required fields. Call them at point of use. */
export interface MemoryContextDeps {
  /** Shared memory tables (store.commonMemory). */
  tables: CommonMemoryTables;
  /** Project registration check (projects.has). */
  hasProject(id: string): boolean;
  /** Registered project (projects.get, name only). */
  project(id: string): Pick<Project, 'name'> | undefined;
  /** One conversation (sessions.get). */
  session(id: string): Session | undefined;
  /** Conversations (sessions.values). */
  sessionList(): Iterable<Session>;
  /** Language of engine input (conversation-language.ts). */
  engineLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  /** Report errors (reportError). */
  reportError(text: string, i18n?: WireText): void;
  /** Reason a shared memory candidate is blocked (candidateBlocked). */
  candidateBlocked: CommonMemoryRequests['candidateBlocked'];
  /** Current shared memory candidate state (candidateView). */
  candidateView: CommonMemoryRequests['candidateView'];
  /** Current settings.commonMemoryAutoSave value. */
  autoSave(): AppSettings['commonMemoryAutoSave'];
  /** Signal memory changes by incrementing memoryStamp and calling changed. */
  memoryChanged(): void;
  /** Save only the conversation header (saveHead). */
  saveHead(next: Session): void;
  /** Snapshot for the UI (snapshot). */
  snapshot(sessionId: string): Snapshot;
}

// Subtract one for each two-unit UTF-16 code point without expanding the string into an array.
function deliveryChars(text: string): number {
  let count = text.length;
  for (let i = 0; i < text.length; i++) {
    if (text.codePointAt(i)! > 0xffff) {
      count--;
      i++;
    }
  }
  return count;
}

export function createMemoryContext(deps: MemoryContextDeps) {
  /** Shared memory text and registered project ID pinned per request. Clear on completion. */
  const memoryPins = new Map<string, { text?: string; projectId?: string }>();

  function delivery(session: Session | undefined, projectId?: string) {
    // Filter expired memories only here via SQL so injection and version hashing use the same list. Skip expiry filtering during recovery (memoryTextFor).
    const { global, project, own } = deps.tables.forDelivery(session?.id ?? '', projectId, Date.now());
    const picked = [...global, ...project, ...own];

    if (!picked.length) return { picked, text: undefined, version: undefined };
    const version = createHash('sha256').update(JSON.stringify(picked.map(item => [item.id, item.rev, item.scope, item.text]))).digest('hex').slice(0, 12);
    const noted = (item: { text: string; expiresAt?: string | null }): string => withExpiryNote(item.text, item.expiresAt);
    const text = engineText(ENGINE_TEXT.commonMemory, deps.engineLanguageOf(session)).block(version, global.map(noted),
      projectId ? { name: deps.project(projectId)!.name, items: project.map(noted) } : undefined, own.map(noted));
    return { picked, text, version };
  }

  function previewMemory(session: Session | undefined, engine: EngineId, newChat?: NewChatPreview, config?: ProviderLink['config']) {
    const source = session ?? newChat;
    const projectId = source?.projectId && deps.hasProject(source.projectId) ? source.projectId : undefined;
    const { picked, text } = delivery(session, projectId);
    const off = source?.temporary || source?.memoryOff || !picked.length;
    const light = config && localLightRun({ config, model: source?.model });
    const memory = off ? (session?.turns.some(turn => turn.memory?.state === 'sent')
      ? engineText(ENGINE_TEXT.commonMemory, deps.engineLanguageOf(session)).withdrawn : undefined) : light ? undefined : text;
    const binding = session?.engineThreads?.[threadSlot(engine, session.engine === engine ? session.account : newChat?.account)];
    const { send, skipped } = pickContextBlocks(engine, binding?.threadId, binding, { memory });
    return { language: deps.engineLanguageOf(session), binding, light, text: send.memory, reused: skipped, memoryExcluded: off || Boolean(light) || skipped,
      withdrawal: off ? send.memory : undefined, memories: picked.map(({ scope, text, expiresAt }) => ({ scope, text, expiresAt })) };
  }

  /** Pin the version in turn.memory at request start. Keep the text and current registered project ID in the request map. */
  function pinCommonMemory(session: Session, turn: Turn): void {
    try {
      const projectId = session.projectId && deps.hasProject(session.projectId) ? session.projectId : undefined;
      const pin: { text?: string; projectId?: string } = projectId ? { projectId } : {};
      const withdrawn = session.turns.some(item => item.id !== turn.id && item.memory?.state === 'sent');
      const stop = (reason: 'temporary' | 'session-off' | 'empty'): void => {
        if (withdrawn) { turn.memory = { state: 'withdrawn', reason }; pin.text = engineText(ENGINE_TEXT.commonMemory, deps.engineLanguageOf(session)).withdrawn; }
        else turn.memory = { state: 'off', reason };
        memoryPins.set(turn.id, pin);
      };
      if (session.temporary) return stop('temporary');
      if (session.memoryOff) return stop('session-off');
      const { picked, version, text } = delivery(session, projectId);
      if (!picked.length) return stop('empty');
      pin.text = text;
      turn.memory = { state: 'sent', version, items: picked.map(item => ({ id: item.id, rev: item.rev, scope: item.scope })),
        chars: picked.reduce((sum, item) => sum + deliveryChars(item.text), 0) };
      memoryPins.set(turn.id, pin);
    } catch (error) {
      deps.reportError(`공통 기억을 읽지 못해 이번 요청에는 싣지 않아. ${message(error)}`);
      delete turn.memory;
    }
  }

  /**
   * Use the pinned shared memory text even when retrying after losing the engine thread. If missing (e.g. after restart),
   * rebuild from stored history using item IDs and versions in the request record. Exclude deleted memories.
   */
  function memoryTextFor(turn: Turn, session: Session): string | undefined {
    const pinned = memoryPins.get(turn.id);
    // Omit even pinned text when lightweight instructions disable memory injection for this request.
    if (pinned && turn.memory?.state !== 'off') return pinned.text;
    const memory = turn.memory;
    if (!memory) return undefined;
    try {
      if (memory.state === 'withdrawn') return engineText(ENGINE_TEXT.commonMemory, deps.engineLanguageOf(session)).withdrawn;
      if (memory.state !== 'sent' || !memory.version) return undefined;
      const global: string[] = [];
      const project: string[] = [];
      const own: string[] = [];
      let projectId: string | undefined;
      for (const item of memory.items ?? []) {
        const found = deps.tables.revisionText(item.id, item.rev);
        if (!found) continue;
        // Reconstruct the original text with that version's expiration time, even if it has passed.
        const noted = withExpiryNote(found.text, found.expiresAt);
        if (found.scope === 'global') global.push(noted);
        else if (found.scope === 'session') own.push(noted);
        else { project.push(noted); projectId ??= found.projectId; }
      }
      if (!global.length && !project.length && !own.length) return undefined;
      const name = projectId ? deps.project(projectId)?.name ?? '' : '';
      return engineText(ENGINE_TEXT.commonMemory, deps.engineLanguageOf(session)).block(memory.version,global, project.length ? { name, items: project } : undefined, own);
    } catch (error) {
      deps.reportError(`공통 기억 글을 다시 만들지 못해 이번 요청에는 싣지 않아. ${message(error)}`);
      return undefined;
    }
  }

  /**
   * Parse a memory block line only with a global, project or conversation prefix. The scope word may be followed by `[~expiration]` before the colon.
   * Discard empty or oversized items without truncation. Reject invalid expiration times to prevent permanent storage. Treat expiring rules as memory candidates.
   * Keep past expiration times so the card can flag them.
   */
  function parseCandidateLine(line: string): { scope: CommonMemoryScope; text: string; rule?: true; expiresAt?: string } | undefined {
    const found = CANDIDATE_LINE.exec(line);
    if (!found) return undefined;
    const rule = /^(규칙|rules)$/i.test(found[1]);
    const scope: CommonMemoryScope = rule || /^(프로젝트|project)$/i.test(found[1]) ? 'project' : /^(이 대화|대화|session|conversation)$/i.test(found[1]) ? 'session' : 'global';
    const text = normalizeMemoryText(found[3]);
    if (!text || memoryChars(text) > COMMON_MEMORY_LIMITS.item) return undefined;
    const expiresAt = found[2] === undefined ? undefined : parseExpiry(found[2]);
    if (found[2] !== undefined && !expiresAt) return undefined;
    // Rule files cannot store expiration times. Clear rule and treat expiring rules as project memory candidates.
    return { scope, text, ...(rule && !expiresAt ? { rule: true as const } : {}), ...(expiresAt ? { expiresAt } : {}) };
  }

  /** Parse raw candidate lines from the final memory block into the turn record up to MEMORY_CANDIDATES_MAX. Skip temporary or memory-disabled conversations. Include the registered project ID pinned at launch even for conversation candidates. The scope chosen at save time determines ownership. */
  function setMemoryCandidates(session: Session, turn: Turn, lines: string[]): void {
    if (!lines.length || session.temporary || session.memoryOff || turn.memory?.reason === 'session-off' || turn.memory?.reason === 'temporary') return;
    const found: Array<{ scope: CommonMemoryScope; text: string; rule?: true; expiresAt?: string }> = [];
    for (const line of lines) {
      const item = parseCandidateLine(line);
      if (item && found.length < MEMORY_CANDIDATES_MAX) found.push(item);
    }
    if (!found.length) return;
    const projectId = memoryPins.get(turn.id)?.projectId;
    turn.memoryCandidates = found.map((item, at): MemoryCandidate => {
      const sensitive = sensitiveReason(item.text);
      return { key: `m${at + 1}`, text: item.text, scope: item.scope, ...(projectId ? { projectId } : {}), ...(sensitive ? { sensitive } : {}), ...(item.rule ? { rule: true as const } : {}),
        ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}) };
    });
  }

  /**
   * After successful result persistence, save eligible pending candidates for turns marked Turn.memoryAuto. Use decision table keys for at-most-once saves and never throw.
   * Record completion in the decision table to prevent startup reprocessing. Never auto-save unmarked older turns even if enabled later.
   */
  function autoSaveCandidates(sessionId: string, turnId: string): void {
    try {
      const session = deps.session(sessionId);
      const turn = session?.turns.find(item => item.id === turnId);
      if (!session || !turn?.memoryAuto || !turn.memoryCandidates?.length || turn.status !== 'completed') return;
      const blocked = deps.candidateBlocked(session, turn);
      // Retry after the result is saved. Leave processing unmarked.
      if (blocked === 'unsaved-result' || deps.tables.autoDone(turnId)) return;
      let saved = false;
      // Finish without saving if automatic saving or conversation memory was disabled in the meantime.
      if (deps.autoSave() && !blocked) {
        // Cache character counts by scope across candidates. After saving, invalidate only that scope so the next read also excludes newly expired memories.
        const usage = new Map<string, number>();
        for (const candidate of turn.memoryCandidates) {
          if (candidate.rule) continue; // Never auto-save rule candidates because they write files.
          const view = deps.candidateView(session, turn, candidate, deps.tables.decision(turnId, candidate.key), undefined, usage);
          if (view.state !== 'pending' || view.autoSkipped || view.expired) continue; // Never auto-save expired candidates.
          const result = deps.tables.saveCandidate(turnId, candidate.key, { scope: candidate.scope, ...(candidate.scope === 'project' && candidate.projectId ? { projectId: candidate.projectId } : {}),
            ...(candidate.scope === 'session' ? { sessionId } : {}), text: candidate.text, how: 'auto', source: { sessionId, turnId }, ...(candidate.expiresAt ? { expiresAt: candidate.expiresAt } : {}) });
          if (result.ok) { saved = true; usage.delete(candidateUsageKey(sessionId, candidate)); }
        }
      }
      deps.tables.markAutoDone(turnId);
      if (saved) deps.memoryChanged();
    } catch (error) { deps.reportError(`기억 후보를 자동으로 저장하지 못했어. ${message(error)}`, wire('wireWork.notice.memoryAutoSaveFailed', wireReason(error))); }
  }

  /** Purge conversation-scoped memory including historical text. Notify on deletion and never throw. */
  function purgeSessionMemory(sessionId: string): void {
    try { if (deps.tables.purgeSession(sessionId) > 0) deps.memoryChanged(); } catch { /* Sweep remaining rows at next startup. */ }
  }

  /** At startup, purge memory for conversations lacking header rows. Preserve failed loads with headers. Never throw. */
  function purgeOrphanMemory(): void {
    try { if (deps.tables.purgeOrphanSessions() > 0) deps.memoryChanged(); } catch { /* Sweep remaining rows at next startup. */ }
  }

  /**
   * Save the branched conversation and copy its memory in one transaction. save calls the storage layer's save or
   * saveSessionWithWorktree and runs inside within that transaction. Skip temporary conversations and notify if memory was copied.
   */
  function saveBranch(fromSessionId: string, toSession: Pick<Session, 'id' | 'temporary'>, save: (inside?: () => void) => void): void {
    if (toSession.temporary) return save();
    let copied = 0;
    save(() => { copied = deps.tables.copySessionInside(fromSessionId, toSession.id); });
    if (copied > 0) deps.memoryChanged();
  }

  /** At startup, resume only marked auto-saves without completion records. Also purge conversation memory lacking a conversation header. */
  function recoverAutoSave(): void {
    purgeOrphanMemory();
    try {
      for (const session of deps.sessionList()) {
        for (const turn of session.turns) if (turn.memoryAuto && turn.memoryCandidates?.length && !deps.tables.autoDone(turn.id)) autoSaveCandidates(session.id, turn.id);
      }
    } catch (error) { deps.reportError(`기억 후보 자동 저장을 이어 하지 못했어. ${message(error)}`, wire('wireWork.notice.memoryAutoSaveResumeFailed', wireReason(error))); }
  }

  /** memoryOff disables both shared and conversation-specific memory for this conversation. */
  function setSessionMemory(session: Session, off: boolean): Snapshot {
    if (session.temporary) throw new WireError(wire('wireWork.memory.sessionTemporary'), '임시 대화는 공통 기억을 쓰지 않아.');
    if ((session.memoryOff === true) === off) return deps.snapshot(session.id);
    const next = { ...session };
    if (off) next.memoryOff = true; else delete next.memoryOff;
    deps.saveHead(next);
    if (off) session.memoryOff = true; else delete session.memoryOff;
    deps.memoryChanged(); return deps.snapshot(session.id);
  }

  /** Clear this request's map entry on completion. */
  function forgetPin(turnId: string): void {
    memoryPins.delete(turnId);
  }

  return { previewMemory, pinCommonMemory, memoryTextFor, setMemoryCandidates, autoSaveCandidates, recoverAutoSave, forgetPin, purgeSessionMemory, saveBranch, setSessionMemory };
}

export type MemoryContext = ReturnType<typeof createMemoryContext>;
