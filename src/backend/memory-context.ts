// Manage shared memory for requests, including pinning, text reconstruction, cleanup and the per-request memoryPins map.
// Access service state only through narrowly scoped deps calls without importing the service.
import { createHash } from 'node:crypto';
import { localLightRun, type ProviderLink } from './local-context';
import { threadSlot } from '../logic/records';
import { pickContextBlocks } from './sent-context';
import { threadsOf } from './live-copies';
import type { EngineId, Project, Session, Snapshot, Turn } from '../shared/contracts';
import type { NewChatPreview } from '../shared/rules-types';
import type { CommonMemoryTables } from './common-memory-store';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { message } from './requests/common';
import { withExpiryNote } from './expiry';
import { deleteMemory, setMemory } from './turn-state';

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
  /** Language of engine input (conversation-language.ts). */
  engineLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  /** Report errors (reportError). */
  reportError(text: string, i18n?: WireText): void;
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

  /** One list item. Continuation lines are indented so they stay inside the item. */
  const listed = (text: string, expiresAt?: string | null): string => withExpiryNote(text, expiresAt).replace(/\n(?=[^\n])/g, '\n  ');

  function delivery(session: Session | undefined, projectId: string | undefined, engine: EngineId | undefined) {
    // Filter expired memories only here via SQL so injection and version hashing use the same list. Skip expiry filtering during recovery (memoryTextFor).
    const { global, project, own } = deps.tables.forDelivery(session?.id ?? '', projectId, Date.now(), engine);
    const picked = [...global, ...project, ...own];

    if (!picked.length) return { picked, text: undefined, version: undefined };
    const version = createHash('sha256').update(JSON.stringify(picked.map(item => [item.id, item.scope, item.text, item.expiresAt]))).digest('hex').slice(0, 12);
    const noted = (item: { text: string; expiresAt?: string | null }): string => listed(item.text, item.expiresAt);
    const text = engineText(ENGINE_TEXT.commonMemory, deps.engineLanguageOf(session)).block(version, global.map(noted),
      projectId ? { name: deps.project(projectId)!.name, items: project.map(noted) } : undefined, own.map(noted));
    return { picked, text, version };
  }

  function previewMemory(session: Session | undefined, engine: EngineId, newChat?: NewChatPreview, config?: ProviderLink['config']) {
    const source = session ?? newChat;
    const projectId = source?.projectId && deps.hasProject(source.projectId) ? source.projectId : undefined;
    const { picked, text } = delivery(session, projectId, engine);
    const off = source?.temporary || source?.memoryOff || !picked.length;
    const light = config && localLightRun({ config, model: source?.model });
    const memory = off ? (session?.turns.some(turn => turn.memory?.state === 'sent')
      ? engineText(ENGINE_TEXT.commonMemory, deps.engineLanguageOf(session)).withdrawn : undefined) : light ? undefined : text;
    const binding = threadsOf(session)?.[threadSlot(engine, session?.engine === engine ? session.account : newChat?.account)];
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
        if (withdrawn) { setMemory(turn, { state: 'withdrawn', reason }); pin.text = engineText(ENGINE_TEXT.commonMemory, deps.engineLanguageOf(session)).withdrawn; }
        else setMemory(turn, { state: 'off', reason });
        memoryPins.set(turn.id, pin);
      };
      if (session.temporary) return stop('temporary');
      if (session.memoryOff) return stop('session-off');
      const { picked, version, text } = delivery(session, projectId, turn.execution?.engine ?? session.engine);
      if (!picked.length) return stop('empty');
      pin.text = text;
      setMemory(turn, { state: 'sent', version, items: picked.map(item => ({ id: item.id, rev: item.rev, scope: item.scope })),
        chars: picked.reduce((sum, item) => sum + deliveryChars(item.text), 0) });
      memoryPins.set(turn.id, pin);
    } catch (error) {
      deps.reportError(`공통 기억을 읽지 못해 이번 요청에는 포함하지 않습니다. ${message(error)}`);
      deleteMemory(turn);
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
        const noted = listed(found.text, found.expiresAt);
        if (found.scope === 'global') global.push(noted);
        else if (found.scope === 'session') own.push(noted);
        else { project.push(noted); projectId ??= found.projectId; }
      }
      if (!global.length && !project.length && !own.length) return undefined;
      const name = projectId ? deps.project(projectId)?.name ?? '' : '';
      return engineText(ENGINE_TEXT.commonMemory, deps.engineLanguageOf(session)).block(memory.version,global, project.length ? { name, items: project } : undefined, own);
    } catch (error) {
      deps.reportError(`공통 기억 글을 다시 만들지 못해 이번 요청에는 포함하지 않습니다. ${message(error)}`);
      return undefined;
    }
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

  return { previewMemory, pinCommonMemory, memoryTextFor, purgeOrphanMemory, forgetPin, purgeSessionMemory, saveBranch, setSessionMemory };
}

export type MemoryContext = ReturnType<typeof createMemoryContext>;
