// Four summary handoff requests for imported terminal history.
// Inject narrow dependencies. Use src/logic/import-summary.ts for decisions and handoff.ts for summary text.
// Send user-facing errors through wire keys only. UI logic never branches on wording.
import type { EngineId, Session, Snapshot, Turn } from '../../shared/contracts';
import type { InstructionLanguage } from '../../shared/engine-text';
import { IMPORT_SUMMARY_CONFIRMED_LIMIT } from '../../shared/handoff-record';
import { WireError, wire } from '../../shared/i18n/wire';
import type { ImportCardFolder, ImportSummaryDecideRequest, ImportSummaryPreview, ImportSummaryStartRequest, MigrateRequest } from '../../shared/requests/migrate';
import { importSummaryStateFor } from '../../logic/import-summary';
import { importedSummaryPrompt, summaryInput } from '../handoff';
import { externalOf, threadFields } from '../live-copies';
import type { AppRequestHandlers } from './types';

export type ImportSummaryKind = Extract<MigrateRequest['kind'], 'import-summary-preview' | 'import-summary-start' | 'import-summary-decide' | 'import-card-folder'>;

/** Job matching SummaryJob in service.ts. importedSummary identifies imported history. */
export interface ImportSummaryJob {
  engine: EngineId;
  account?: string;
  model: string;
  prompt: string;
  coversTurnId: string;
  inputTurns: number;
  skippedTurns: number;
  importedSummary: true;
}

export interface ImportSummaryDeps {
  session(id: string): Session | undefined;
  /** Next engine and account ID, omitted when the engine is unknown. */
  target(session: Session): { engine: EngineId; account?: string } | undefined;
  accountName(account: string): string | undefined;
  canSummarize(engine: EngineId, account?: string): boolean;
  modelFor(engine: EngineId, account: string | undefined, wanted?: string): string;
  /** Language of text supplied to the summary model. */
  engineLanguageOf(session: Session): InstructionLanguage;
  answerLanguageName(session: Session): string;
  filledCopies(session: Session, turns: readonly Turn[]): Turn[];
  /** After startup checks, resolve the target engine and account and start one job per request ID. */
  begin(session: Session, request: ImportSummaryStartRequest, makeJob: (to: { engine: EngineId; account?: string }) => ImportSummaryJob): Promise<Snapshot>;
  /** Save the header and compaction history without touching request rows. Throw on failure. */
  saveHead(session: Session): void;
  changed(sessionId: string): void;
  snapshot(sessionId: string): Snapshot;
  glance(path: string): Promise<{ branch?: string; changed: number } | null>;
}

/** Extract the summarizer account after the colon in engine:account. Omit home for the default account. */
function sourceAccountOf(source: string): string | undefined {
  const account = source.slice(source.indexOf(':') + 1);
  return account === 'home' ? undefined : account;
}

function summaryState(session: Session, to: { engine: EngineId; account?: string }) {
  return importSummaryStateFor({ turns: session.turns, compactions: session.compactions, ...threadFields(session) }, to.engine, to.account);
}

export function createImportSummaryRequests(deps: ImportSummaryDeps) {
  function known(sessionId: string): Session {
    const session = deps.session(sessionId);
    if (!session) throw new WireError(wire('wireWork.commandAllows.noSession'));
    return session;
  }

  function targetOf(session: Session): { engine: EngineId; account?: string } {
    const to = deps.target(session);
    if (!to) throw new WireError(wire('wireWork.importSummary.off'));
    return to;
  }

  /** Prefer the source engine and account to avoid sending text to another provider. Otherwise use the recipient if available. */
  function summarizerOf(session: Session, to: { engine: EngineId; account?: string }): { by: EngineId; account?: string; sameProvider: boolean } | undefined {
    const external = externalOf(session);
    if (!external) return undefined;
    const account = sourceAccountOf(external.source);
    if (deps.canSummarize(external.engine, account)) return { by: external.engine, ...(account ? { account } : {}), sameProvider: true };
    if (deps.canSummarize(to.engine, to.account)) return { by: to.engine, ...(to.account ? { account: to.account } : {}), sameProvider: false };
    return undefined;
  }

  /** Include all imported requests in summary input. */
  function inputOf(session: Session) {
    const turns = session.turns.filter(turn => turn.imported);
    const input = summaryInput(turns, deps.engineLanguageOf(session),externalOf(session)?.engine, slice => deps.filledCopies(session, slice));
    return { turns, input };
  }

  return {
    /** Compute input size here only and report current target state, summarizer and destination. */
    preview(sessionId: string): ImportSummaryPreview {
      const session = known(sessionId);
      const to = targetOf(session);
      const { state, record } = summaryState(session, to);
      const base = { state, to: to.engine, ...(to.account ? { toAccount: to.account, ...(deps.accountName(to.account) ? { toAccountName: deps.accountName(to.account) } : {}) } : {}) };
      if (state === 'off') return { ...base, turns: 0, skipped: 0, chars: 0 };
      const { input } = inputOf(session);
      const counts = { turns: input.turns, skipped: input.skipped, chars: input.text.length };
      const done = record && (state === 'ready' || state === 'confirmed') ? { compactionId: record.id, text: record.summary ?? '' } : {};
      const who = summarizerOf(session, to);
      if (!who) return { ...base, ...counts, ...done, blocked: 'no-summarizer' };
      const byName = who.account ? deps.accountName(who.account) : undefined;
      return { ...base, ...counts, ...done, by: who.by, ...(who.account ? { byAccount: who.account, ...(byName ? { byAccountName: byName } : {}) } : {}),
        model: deps.modelFor(who.by, who.account, who.by === to.engine ? session.model : undefined), sameProvider: who.sameProvider };
    },

    /** Start only from none. ready, confirmed and running already exist. Reject off and use no fallback engine. */
    start(request: ImportSummaryStartRequest): Promise<Snapshot> {
      const session = known(request.sessionId);
      return deps.begin(session, request, to => {
        // Reject target or summarizer changes since display to prevent sending text to another provider. Two absent values match.
        if (to.engine !== request.to || to.account !== request.toAccount) throw new WireError(wire('wireWork.importSummary.changed'));
        const { state } = summaryState(session, to);
        if (state === 'off') throw new WireError(wire('wireWork.importSummary.off'));
        if (state === 'running') throw new WireError(wire('wireWork.importSummary.running'));
        if (state !== 'none') throw new WireError(wire('wireWork.importSummary.exists'));
        const who = summarizerOf(session, to);
        if (!who) throw new WireError(wire('wireWork.importSummary.noSummarizer'));
        if (who.by !== request.summarizer || who.account !== request.summarizerAccount) throw new WireError(wire('wireWork.importSummary.changed'));
        const { turns, input } = inputOf(session);
        return { engine: who.by, ...(who.account ? { account: who.account } : {}), model: deps.modelFor(who.by, who.account, who.by === to.engine ? session.model : undefined),
          prompt: importedSummaryPrompt(deps.engineLanguageOf(session),input, deps.answerLanguageName(session)), coversTurnId: turns.at(-1)!.id,
          inputTurns: input.turns, skippedTurns: input.skipped, importedSummary: true };
      });
    },

    /** Confirm for the current target, revoke confirmation or discard completed summaries even while the conversation runs. */
    decide(request: ImportSummaryDecideRequest): Snapshot {
      const session = known(request.sessionId);
      const index = session.compactions?.findIndex(item => item.id === request.compactionId) ?? -1;
      const found = session.compactions?.[index];
      if (!found?.importedSummary || found.status !== 'completed') throw new WireError(wire('wireWork.importSummary.missing'));
      if (found.importedSummary.discardedAt && request.decision === 'confirm') throw new WireError(wire('wireWork.importSummary.missing'));
      const next = structuredClone(found);
      const info = next.importedSummary!;
      let changed = false;
      if (request.decision === 'discard') {
        if (!info.discardedAt) { info.discardedAt = new Date().toISOString(); changed = true; }
        if (info.confirmed.length) { info.confirmed = []; changed = true; }
      } else {
        const to = targetOf(session);
        if (request.decision === 'confirm' && (to.engine !== request.to || to.account !== request.toAccount)) throw new WireError(wire('wireWork.importSummary.changed'));
        const at = info.confirmed.findIndex(item => item.engine === to.engine && item.account === to.account);
        if (request.decision === 'confirm' && at < 0) {
          info.confirmed = [...info.confirmed, { engine: to.engine, ...(to.account ? { account: to.account } : {}), at: new Date().toISOString() }].slice(-IMPORT_SUMMARY_CONFIRMED_LIMIT);
          changed = true;
        }
        if (request.decision === 'cancel' && at >= 0) {
          info.confirmed = info.confirmed.filter((_, position) => position !== at);
          changed = true;
        }
      }
      if (changed) {
        // Update only this field in memory after saving. Preserve other history objects to retain active summaries.
        const list = [...session.compactions!];
        list[index] = next;
        deps.saveHead({ ...session, compactions: list });
        session.compactions![index] = next;
        deps.changed(session.id);
      }
      return deps.snapshot(session.id);
    },

    /** Resume card folder row. Return { none: true } for non-repositories or read failures. */
    async folder(sessionId: string): Promise<ImportCardFolder> {
      const session = known(sessionId);
      // Read external folder information only for imported conversations.
      if (!externalOf(session)) return { none: true };
      return (await deps.glance(session.projectPath)) ?? { none: true };
    },
  };
}

export type ImportSummaryRequests = ReturnType<typeof createImportSummaryRequests>;

/** Handlers by kind. inputs/migrate.ts validates IDs and the three decision values. */
export function importSummaryHandlers(requests: ImportSummaryRequests): AppRequestHandlers<ImportSummaryKind> {
  return {
    'import-summary-preview': request => requests.preview(request.sessionId),
    'import-summary-start': request => requests.start(request),
    'import-summary-decide': request => requests.decide(request),
    'import-card-folder': request => requests.folder(request.sessionId),
  };
}
