import { createHash } from 'node:crypto';
import type { RestoreFileResult, RestorePlan, RestorePlanItem, Session, Turn } from '../shared/contracts';
import type { KeptEntry, KeptState } from '../shared/session-run';
import { wire, wireKo, type WireText } from '../shared/i18n/wire';
import { keptPath } from './kept-files';
import type { CheckpointVault, SnapshotFile } from './checkpoints';

type Place = (dir: string, parts: string[], file: SnapshotFile) => Promise<{ text: string; i18n: WireText } | undefined>;

function same(a: KeptState, b?: KeptState): boolean {
  if (a.kind === 'absent') return b?.kind === 'absent';
  return a.kind !== 'skipped' && b?.kind === a.kind && a.blob === b.blob;
}

/** Recheck the state observed during planning immediately before writing and on trash approval. */
export class KeptRestore {
  private readonly work = new Map<string, { current: KeptState; before: KeptState }>();
  private readonly dir: string;

  constructor(private readonly store: CheckpointVault['kept'], private readonly session: Session, private readonly turn: Turn,
    private readonly title: string, private readonly safeParts: (path: string) => string[] | undefined) {
    this.dir = session.projectPath;
  }

  async plan(): Promise<RestorePlan> {
    this.work.clear();
    const { session, turn, dir } = this;
    const index = session.turns.findIndex(item => item.id === turn.id);
    const turns = index < 0 ? [turn] : session.turns.slice(index);
    const plan: RestorePlan = { ok: false, kind: 'rewind', sessionId: session.id, turnId: turn.id, title: this.title,
      items: [], otherSessions: [], hash: '' };
    const entries = new Map<string, KeptEntry>();
    const paths = new Set<string>();
    const checked = new Map<string, string | undefined>();
    const inFolder = async (path: string): Promise<string | undefined> => {
      if (!checked.has(path)) checked.set(path, await keptPath(dir, path));
      return checked.get(path);
    };
    let shared = false;
    let mixed = false;
    for (const item of turns) {
      const slot = item.checkpoint;
      if (slot && (slot.dir !== dir || (slot.worktreeId ?? '') !== (session.worktreeId ?? '')))
        return { ...plan, reason: wireKo(wire('wireWork.restore.turnMovedFolder')), reasonI18n: wire('wireWork.restore.turnMovedFolder') };
      if (slot?.before || slot?.after)
        return { ...plan, reason: wireKo(wire('wireWork.restore.keptSnapshot')), reasonI18n: wire('wireWork.restore.keptSnapshot') };
      shared ||= !!(slot?.concurrent?.length || slot?.concurrentOverflow);
      mixed ||= !!slot?.mixed;
      for (const entry of Array.isArray(slot?.kept?.entries) ? slot.kept.entries : []) {
        const path = await inFolder(entry.path);
        if (!path || !this.safeParts(path)) continue;
        entries.set(path, { ...entry, path, before: entries.get(path)?.before ?? entry.before });
        paths.add(path);
      }
      for (const change of item.changes ?? []) {
        const path = await inFolder(change.path);
        if (!path || !this.safeParts(path)) continue;
        paths.add(path);
      }
    }
    const hash = createHash('sha256').update(JSON.stringify([session.id, turn.id, dir, session.worktreeId]));
    for (const path of [...paths].sort()) {
      const entry = entries.get(path);
      const before = entry?.before;
      const missing: RestorePlanItem = { path, group: 'protect', reason: 'unknown', note: wireKo(wire('wireWork.restore.keptMissing')), noteI18n: wire('wireWork.restore.keptMissing') };
      if (!before || before.kind === 'skipped' || !this.safeParts(path)) {
        plan.items.push(missing);
        continue;
      }
      const { state } = await this.store.probe(dir, path);
      hash.update(JSON.stringify([path, state, before, entry?.after]));
      if (same(state, before)) continue;
      if (state.kind === 'skipped') {
        const noteI18n = wire('wireWork.restore.keptReadFailed');
        plan.items.push({ path, group: 'protect', reason: 'unknown', note: wireKo(noteI18n), noteI18n });
        continue;
      }
      if (before.kind !== 'absent' && !await this.store.read(session.id, before.blob)) {
        plan.items.push(missing);
        continue;
      }
      const action = before.kind === 'absent' ? 'trash' : 'write';
      this.work.set(path, { current: state, before });
      const reason = shared ? 'shared' : mixed ? 'mixed' : !entry?.after || entry.after.kind === 'skipped' ? 'unknown'
        : !same(state, entry.after) ? 'changed' : undefined;
      if (reason) {
        const noteI18n = wire(`wireWork.restore.protect.${reason}`);
        plan.items.push({ path, group: 'protect', wouldDo: action, reason, note: wireKo(noteI18n), noteI18n });
      } else plan.items.push({ path, group: action === 'trash' ? 'trash' : 'restore' });
    }
    const guidance = wire('wireWork.restore.keptOnly');
    return { ...plan, ok: true, hash: hash.update(JSON.stringify(plan.items)).digest('hex'),
      reason: wireKo(guidance), reasonI18n: guidance };
  }

  async write(path: string, action: 'write' | 'trash', place: Place): Promise<RestoreFileResult> {
    const item = this.work.get(path);
    const skipped = (reasonI18n: WireText, reason = wireKo(reasonI18n)): RestoreFileResult => ({
      path, action, outcome: 'skipped', reason, reasonI18n,
    });
    if (!item || !same((await this.store.probe(this.dir, path)).state, item.current)) return skipped(wire('wireWork.restore.keptWriteChanged'));
    if (action === 'trash') return { path, action, outcome: 'pending' };
    const { before } = item;
    if (before.kind === 'absent' || before.kind === 'skipped') return skipped(wire('wireWork.restore.keptWriteMissing'));
    const bytes = await this.store.read(this.session.id, before.blob);
    if (!bytes) return skipped(wire('wireWork.restore.keptReadFailed'));
    const why = await place(this.dir, path.split('/'), { kind: before.kind, bytes });
    return why ? skipped(why.i18n, why.text) : { path, action, outcome: 'written' };
  }

  async trashExpectation(path: string) {
    const { state } = await this.store.probe(this.dir, path);
    if (state.kind === 'absent' || state.kind === 'skipped' || !same(state, this.work.get(path)?.current)) return undefined;
    return { kind: state.kind, size: state.size, sha256: state.blob };
  }
}
