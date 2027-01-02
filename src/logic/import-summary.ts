// The UI and backend share handoff rules for summaries of history imported from a terminal.
import type { Compaction, EngineId, SessionView } from '../shared/contracts';
import type { ImportSummaryStateValue } from '../shared/requests/migrate';
import { threadSlot } from './records';

type ImportedSession = Pick<SessionView, 'externalThread' | 'turns' | 'engineThreads'>;

export type ImportSummaryState = ImportSummaryStateValue;

/** Check whether the target engine or account excludes imported history from handoff, matching the notice in renderer/model-picker.ts. */
export function importedLeftFor(session: Pick<SessionView, 'externalThread' | 'turns'>, to: EngineId, account?: string): boolean {
  const external = session.externalThread;
  if (!external) return false;
  if (!session.turns.some(turn => turn.imported)) return false;
  return external.engine !== to || external.source.slice(external.source.indexOf(':') + 1) !== (account ?? 'home');
}

/** Latest imported history summary that has not been discarded, or undefined if none. */
export function importSummaryRecord(compactions: Compaction[] | undefined): Compaction | undefined {
  return [...(compactions ?? [])].reverse().find(item => item.importedSummary !== undefined && !item.importedSummary.discardedAt);
}

/** Summary handoff is off if the target already has a thread binding or the imported history would transfer directly. */
export function importSummaryStateFor(session: ImportedSession & Pick<SessionView, 'compactions'>, to: EngineId, account?: string): { state: ImportSummaryState; record?: Compaction } {
  if (!importedLeftFor(session, to, account)) return { state: 'off' };
  if (session.engineThreads?.[threadSlot(to, account)]) return { state: 'off' };
  const record = importSummaryRecord(session.compactions);
  if (!record) return { state: 'none' };
  if (record.status === 'running') return { state: 'running', record };
  if (record.status !== 'completed') return { state: 'none', record };
  const confirmed = record.importedSummary?.confirmed.some(item => item.engine === to && item.account === account) === true;
  return { state: confirmed ? 'confirmed' : 'ready', record };
}

/** Latest completed summary confirmed for this target, excluding discarded or empty summaries. */
export function confirmedImportSummary(compactions: Compaction[] | undefined, engine: EngineId, account?: string): Compaction | undefined {
  return [...(compactions ?? [])].reverse().find(item => item.importedSummary !== undefined
    && !item.importedSummary.discardedAt
    && item.status === 'completed'
    && Boolean(item.summary?.trim())
    && item.importedSummary.confirmed.some(entry => entry.engine === engine && entry.account === account));
}
